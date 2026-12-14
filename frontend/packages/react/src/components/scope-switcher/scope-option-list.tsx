import type { ReactNode, UIEventHandler } from 'react';
import { Highlight } from './highlight.js';
import { moveScopeFocus } from './scope-keyboard.js';
import type { ScopeSwitcherOption } from './types.js';

export interface ScopeOptionListProps<
  T extends ScopeSwitcherOption = ScopeSwitcherOption,
> {
  options: readonly T[];
  value: string;
  'aria-label'?: string;
  busy?: boolean;
  keyword?: string;
  className?: string;
  optionClassName?: string;
  onChange?: (option: T) => void;
  onScroll?: UIEventHandler<HTMLDivElement>;
  renderOption?: (option: T, highlightedLabel: ReactNode) => ReactNode;
}

/** 嵌入已有面板时，由外层管理弹层和初始焦点。筛选结果不改变选中值。 */
export function ScopeOptionList<T extends ScopeSwitcherOption>({
  options,
  value,
  busy,
  keyword = '',
  className,
  optionClassName,
  onChange,
  onScroll,
  renderOption,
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
        const disabled = option.disabled || busy;
        const text = <Highlight text={option.label} keyword={keyword} />;
        return (
          <div
            key={option.id}
            tabIndex={disabled ? -1 : 0}
            role="option"
            aria-selected={option.id === value}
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
              onChange?.(option);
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
                onChange?.(option);
              }
            }}
          >
            {renderOption ? renderOption(option, text) : text}
          </div>
        );
      })}
    </div>
  );
}
