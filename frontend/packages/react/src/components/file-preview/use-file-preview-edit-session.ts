import { useEffect, useRef } from 'react';
import type { FilePreviewFileTab } from './types.js';

/** Each editor owns its host capability until it saves or is abandoned. */
export function useFilePreviewEditSession(activeTabKey: string) {
  const session = useRef<{
    key: string;
    capability: FilePreviewFileTab['editing'];
    draft: string;
  }>(undefined);
  const cancel = (key = activeTabKey) => {
    const previous = session.current;
    if (previous?.key !== key) return;
    session.current = undefined;
    previous.capability?.onCancel?.(previous.draft);
  };
  // The host may switch a controlled tab without a click, or remove the preview.
  // Release that tab's external editing capability after commit; rendering cannot
  // invoke host callbacks. Keyed cleanup cannot cancel a newly attached editor.
  useEffect(
    () => () => {
      const previous = session.current;
      if (previous?.key !== activeTabKey) return;
      session.current = undefined;
      previous.capability?.onCancel?.(previous.draft);
    },
    [activeTabKey],
  );
  return {
    capability:
      session.current?.key === activeTabKey
        ? session.current.capability
        : undefined,
    start: (capability: FilePreviewFileTab['editing']) => {
      if (session.current) cancel(session.current.key);
      session.current = { key: activeTabKey, capability, draft: '' };
    },
    updateDraft: (draft: string) => {
      if (session.current?.key === activeTabKey) session.current.draft = draft;
    },
    finish: () => {
      if (session.current?.key === activeTabKey) session.current = undefined;
    },
    cancel,
  };
}
