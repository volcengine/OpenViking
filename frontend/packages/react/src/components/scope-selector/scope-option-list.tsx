import type { RootAttributes } from '../../shared/root-attributes.js';
import { Highlight } from './highlight.js';
import { moveScopeFocus } from './scope-keyboard.js';
import type { InlineScopeProps, ScopeSelectorOption } from './types.js';

export function ScopeOptionList<T extends ScopeSelectorOption>({
  root,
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
}: InlineScopeProps<T> & { root?: RootAttributes }) {
  return (
    <div
      {...root}
      role="listbox"
      tabIndex={root?.tabIndex ?? -1}
      className={root?.className ?? className}
      aria-label={root?.['aria-label'] ?? label}
      aria-busy={busy ?? root?.['aria-busy']}
      onScroll={onScroll}
      onKeyDown={(event) => {
        root?.onKeyDown?.(event);
        if (!event.defaultPrevented) moveScopeFocus(event);
      }}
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
