import type { KeyboardEvent } from 'react';

export function navigateListKeyboard(
  event: KeyboardEvent<HTMLElement>,
  container: HTMLElement | null,
  {
    selector,
    filter,
    onClose,
    closeOnTab = false,
    stopArrowPropagation = false,
  }: {
    selector: string;
    filter?: (node: HTMLElement) => boolean;
    onClose: () => void;
    closeOnTab?: boolean;
    stopArrowPropagation?: boolean;
  },
) {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    onClose();
    return;
  }
  if (closeOnTab && event.key === 'Tab') {
    onClose();
    return;
  }
  const all = [...(container?.querySelectorAll<HTMLElement>(selector) ?? [])];
  const items = filter ? all.filter(filter) : all;
  if (!items.length) return;
  const index = items.indexOf(document.activeElement as HTMLElement);
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    if (stopArrowPropagation) event.stopPropagation();
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const next =
      index < 0
        ? step > 0
          ? 0
          : items.length - 1
        : (index + step + items.length) % items.length;
    items[next]?.focus();
  } else if (event.key === 'Home') {
    event.preventDefault();
    items[0]?.focus();
  } else if (event.key === 'End') {
    event.preventDefault();
    items.at(-1)?.focus();
  }
}
