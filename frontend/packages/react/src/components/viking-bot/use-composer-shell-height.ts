import { useEffect, type RefObject } from 'react';

export function useComposerShellHeight(
  shellRef: RefObject<HTMLDivElement | null>,
) {
  // Observe committed sender geometry for multiline input and attachments. The
  // observer handles external layout changes and disconnects when the shell unmounts.
  useEffect(() => {
    const shell = shellRef.current;
    const sender = shell?.firstElementChild as HTMLElement | null;
    if (!shell || !sender || typeof ResizeObserver === 'undefined') {
      return;
    }
    const syncHeight = (nextHeight: number) => {
      if (nextHeight <= 0) {
        return;
      }
      shell.style.height = `${Math.ceil(nextHeight)}px`;
    };
    syncHeight(sender.getBoundingClientRect().height);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      const nextHeight =
        entry?.borderBoxSize?.[0]?.blockSize ??
        sender.getBoundingClientRect().height;
      syncHeight(nextHeight);
    });
    observer.observe(sender);
    return () => {
      observer.disconnect();
      shell.style.height = '';
    };
  }, [shellRef]);
}
