import { useRef, useState } from 'react';
import type { ContextPickerEntry, ContextPickerProps } from './types.js';

/** Compare identities without modifying the URI returned to the owner. */
export const normalizeUri = (uri: string) =>
  uri === 'viking://' ? uri : uri.replace(/\/+$/, '');
export function selectionOf(
  entries: readonly ContextPickerEntry[],
  multiple = false,
) {
  const values = new Map<string, ContextPickerEntry>();
  for (const { uri, type, name } of entries) {
    const key = normalizeUri(uri);
    if (!values.has(key)) values.set(key, { uri, name, type });
    if (!multiple) break;
  }
  return [...values.values()];
}

/** The owner surfaces domain failures. Never close or discard a draft on rejection. */
export function usePickerSubmit(onConfirm: ContextPickerProps['onConfirm']) {
  const lock = useRef(false);
  const [pending, setPending] = useState(false);
  function submit(items: readonly ContextPickerEntry[]) {
    if (lock.current || !onConfirm) return;
    lock.current = true;
    try {
      const result = onConfirm(items);
      if (!result || typeof result.then !== 'function') {
        lock.current = false;
        return;
      }
      setPending(true);
      const finish = () => {
        lock.current = false;
        setPending(false);
      };
      void result.then(finish, finish);
    } catch (error) {
      lock.current = false;
      throw error;
    }
  }
  return { pending, confirm: onConfirm ? submit : undefined };
}
