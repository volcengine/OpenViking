import type { ReactNode, UIEventHandler } from 'react';
import { Highlight } from './highlight.js';
import { moveScopeFocus } from './scope-keyboard.js';
import type { ScopeSwitcherOption } from './types.js';

export interface ScopeOptionListProps<
  T extends ScopeSwitcherOption = ScopeSwitcherOption,
> {
  /** 传入可见选项，回调保留附加字段。Visible options with their original item type. */
  options: readonly T[];
  /** 当前选中项的 id，过滤时仍由宿主保留。Selected ID, independent of filtering. */
  selectedKey: string;
  /** 选中或重选时回传 ID 和完整选项。Write back the key after selection or reselection. */
  onSelectionChange: (key: string, option: T) => void;
  /** 高亮匹配文本，过滤由外层处理。Highlights matches without filtering the list. */
  query?: string;
  /** 切换期间禁用选择。Prevents selection while switching. */
  busy?: boolean;
  /** 自定义行内容，可复用已高亮的标签。Render an option with its highlighted label. */
  renderItem?: (option: T, highlightedLabel: ReactNode) => ReactNode;
  /** 列表滚动事件，宿主按需加载下一页。Use the scroll event for pagination. */
  onScroll?: UIEventHandler<HTMLDivElement>;
  /** 为嵌入的列表提供可访问名称。Accessible name for the listbox. */
  'aria-label'?: string;
  /** 附加样式类。Additional CSS class. */
  className?: string;
  /** 选项行的附加类名。Additional option class. */
  optionClassName?: string;
}

/**
 * 在已有弹层中选取一项，宿主控制选中值与焦点。
 * Embed in a host panel and write back the selected key.
 *
 * @example
 * ```tsx
 * import { useState } from 'react'
 * import { ScopeOptionList } from '@openviking/react/components/scope-switcher'
 * import '@openviking/react/components/scope-switcher/style.css'
 *
 * function Demo() {
 *   const [key, select] = useState('a')
 *   return <ScopeOptionList aria-label="Space" options={[{id:'a',label:'A'}, {id:'b',label:'B'}]} selectedKey={key} onSelectionChange={select} />
 * }
 * ```
 */
export function ScopeOptionList<T extends ScopeSwitcherOption>({
  options,
  selectedKey,
  busy,
  query = '',
  className,
  optionClassName,
  onSelectionChange,
  onScroll,
  renderItem,
  'aria-label': label,
}: ScopeOptionListProps<T>) {
  return (
    <div
      role="listbox"
      tabIndex={-1}
      className={className}
      aria-label={label}
      aria-busy={busy}
      onScroll={onScroll}
      onKeyDown={moveScopeFocus}
    >
      {options.map((option) => {
        const disabled = option.disabled || busy || !onSelectionChange;
        const text = <Highlight text={option.label} keyword={query} />;
        return (
          <div
            key={option.id}
            tabIndex={disabled ? -1 : 0}
            role="option"
            aria-selected={option.id === selectedKey}
            aria-disabled={disabled || undefined}
            aria-label={option.description ? undefined : option.label}
            className={optionClassName}
            onClick={(event) => {
              const target = event.target as Element;
              // 行内操作和外挂菜单只处理自己的事件。
              if (
                disabled ||
                event.defaultPrevented ||
                !event.currentTarget.contains(target) ||
                target.closest(
                  'button, a, input, select, textarea, [role="button"]',
                )
              )
                return;
              onSelectionChange(option.id, option);
            }}
            onKeyDown={(event) => {
              if (
                event.target !== event.currentTarget ||
                disabled ||
                event.defaultPrevented ||
                event.nativeEvent.isComposing
              )
                return;
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onSelectionChange(option.id, option);
              }
            }}
          >
            {renderItem ? renderItem(option, text) : text}
          </div>
        );
      })}
    </div>
  );
}
