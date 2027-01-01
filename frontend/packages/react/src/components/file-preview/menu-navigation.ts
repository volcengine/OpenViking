export function focusBoundaryMenuItem(
  container: HTMLElement | null,
  selector: string,
  direction: 'first' | 'last',
): boolean {
  const items = container?.querySelectorAll<HTMLElement>(selector);
  const target = direction === 'last' ? items?.[items.length - 1] : items?.[0];
  if (!target) return false;
  target.focus();
  return true;
}

export function getMenuBoundaryDirection(key: string): 'first' | 'last' | null {
  if (key === 'ArrowDown') return 'first';
  if (key === 'ArrowUp') return 'last';
  return null;
}
