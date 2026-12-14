import type { ReactNode, UIEventHandler } from 'react';
import { Highlight } from './highlight.js';
import { moveScopeFocus } from './scope-keyboard.js';
import type { ScopeSwitcherOption } from './types.js';

export interface ScopeOptionListProps<
  T extends ScopeSwitcherOption = ScopeSwitcherOption,
> {
  options: readonly T[];
  selectedKey: string;
  onSelectionChange: (key: string, option: T) => void;
  query?: string;
  busy?: boolean;
  renderItem?: (option: T, highlightedLabel: ReactNode) => ReactNode;
  onScroll?: UIEventHandler<HTMLDivElement>;
  'aria-label'?: string;
  className?: string;
  optionClassName?: string;
}

/** 嵌入已有面板时，由外层管理弹层和初始焦点。筛选结果不改变选中值。 */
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
