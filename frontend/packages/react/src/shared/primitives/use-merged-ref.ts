import { useCallback, type Ref, type RefObject } from 'react';

/** Preserve a callback's cleanup through nested trigger wrappers. */
export function useMergedRef<T extends HTMLElement>(
  ref: Ref<T> | undefined,
  target: RefObject<T | null>,
) {
  return useCallback(
    (node: T | null) => {
      target.current = node;
      if (typeof ref !== 'function') {
        if (ref) ref.current = node;
        return;
      }
      const cleanup = ref(node);
      if (typeof cleanup === 'function') {
        return () => {
          target.current = null;
          cleanup();
        };
      }
    },
    [ref, target],
  );
}
