import { useCallback, useRef } from 'react';
import type { RefObject } from 'react';

function focusCommandInput(
  panel: HTMLDivElement,
  input: HTMLTextAreaElement | null,
) {
  if (
    !input?.isConnected ||
    !panel.contains(input) ||
    input.disabled ||
    input.readOnly ||
    input.closest('[hidden]')
  ) {
    return false;
  }
  input.focus({ preventScroll: true });
  return input.ownerDocument.activeElement === input;
}

export function useConsoleCommandInput(
  commandPanel: RefObject<HTMLDivElement | null>,
) {
  const input = useRef<HTMLTextAreaElement | null>(null);
  const attachInput = useCallback(
    (node: HTMLTextAreaElement | null) => {
      input.current = node;
      const panel = commandPanel.current;
      // Only finish recovery if focus stayed in the panel during loading.
      if (panel && panel.ownerDocument.activeElement === panel) {
        focusCommandInput(panel, node);
      }
    },
    [commandPanel],
  );
  return [input, attachInput] as const;
}

/** Restore focus only when removing a Console region removed its owner. */
export function useConsoleFocusRecovery(
  commandPanel: RefObject<HTMLDivElement | null>,
  commandInput: RefObject<HTMLTextAreaElement | null>,
) {
  const source = useRef<HTMLDivElement | null>(null);
  return useCallback(
    (node: HTMLDivElement | null) => {
      const previous = source.current;
      source.current = node;
      if (node || !previous) return;
      const document = previous.ownerDocument;
      const focused = document.activeElement;
      if (!focused || !previous.contains(focused)) return;
      // Ref detachment precedes DOM deletion. Wait for this commit to expose
      // the surviving command panel, then reject ref replays, unmounts and any
      // focus the user or host has already moved to another element.
      queueMicrotask(() => {
        if (source.current || previous.isConnected || focused.isConnected)
          return;
        const current = document.activeElement;
        if (current && current !== document.body && current !== focused) return;
        const panel = commandPanel.current;
        if (!panel?.isConnected || panel.closest('[hidden]')) return;
        if (focusCommandInput(panel, commandInput.current)) return;
        // A hidden/unavailable input may refuse focus, while a host focus
        // handler may deliberately move it elsewhere. Only the former falls back.
        const after = document.activeElement;
        if (after && after !== document.body && after !== focused) return;
        if (!panel.isConnected || panel.closest('[hidden]')) return;
        panel.focus({ preventScroll: true });
      });
    },
    [commandPanel, commandInput],
  );
}
