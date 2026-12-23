import { useLayoutEffect, useRef } from 'react';
import type { NoticeItem } from './types.js';

interface Entry {
  notice: NoticeItem;
  remove: (id: string) => void;
  timer?: number;
  paused: boolean;
  expired: boolean;
}

function clear(entry: Entry) {
  window.clearTimeout(entry.timer);
  entry.timer = undefined;
}

function dismiss(entry: Entry) {
  // A host can reject a close request and restore the button. Only suppress
  // repeated timeouts. A new explicit click must still reach the host.
  clear(entry);
  entry.expired = true;
  entry.notice.onDismiss?.();
  entry.remove(entry.notice.id);
}

function schedule(entry: Entry) {
  clear(entry);
  const duration = entry.notice.duration ?? 3000;
  if (!entry.paused && !entry.expired && duration > 0)
    entry.timer = window.setTimeout(() => dismiss(entry), duration);
}

// Only visible cards render. Keep timers and final removal keyed to the full
// logical list, so folding/expanding or changing the visual style is harmless.
function createStack() {
  const entries = new Map<string, Entry>();
  return {
    update(notices: readonly NoticeItem[], remove: Entry['remove']) {
      const ids = new Set(notices.map((item) => item.id));
      for (const [id, entry] of entries) {
        if (ids.has(id)) continue;
        clear(entry);
        entries.delete(id);
        entry.notice.onClose?.();
      }
      for (const notice of notices) {
        const old = entries.get(notice.id);
        if (old) {
          const changed =
            (old.notice.duration ?? 3000) !== (notice.duration ?? 3000);
          old.notice = notice;
          old.remove = remove;
          if (changed) {
            old.expired = false;
            schedule(old);
          }
        } else {
          const entry = { notice, remove, paused: false, expired: false };
          entries.set(notice.id, entry);
          schedule(entry);
        }
      }
    },
    pause(id: string, paused: boolean) {
      const entry = entries.get(id);
      if (!entry || entry.paused === paused) return;
      entry.paused = paused;
      schedule(entry);
    },
    dismiss(id: string) {
      const entry = entries.get(id);
      if (entry) dismiss(entry);
    },
    dispose() {
      entries.forEach(clear);
      entries.clear();
    },
  };
}

export type StackCard = NoticeItem & { stack?: ReturnType<typeof createStack> };

export function useStackNotices(
  notices: NoticeItem[],
  remove: Entry['remove'],
): StackCard[] {
  const owner = useRef<ReturnType<typeof createStack> | null>(null);
  if (!owner.current) owner.current = createStack();
  const stack = owner.current;
  // Publish only committed host callbacks and reconcile the browser timers
  // before the next event. Teardown cancels timers without reporting a removal.
  useLayoutEffect(() => {
    stack.update(notices, remove);
  });
  // Cancel remaining browser timers on unmount, including Strict Mode replay.
  useLayoutEffect(() => () => stack.dispose(), [stack]);
  return notices.map((item) => ({ ...item, stack }));
}
