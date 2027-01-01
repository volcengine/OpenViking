import { useEffect, useRef } from 'react';
import type { ConsoleMode } from './types.js';

export function useLeaveConversation(
  mode: ConsoleMode | undefined,
  leaveConversation?: () => void,
) {
  const previousMode = useRef(mode);
  // Synchronize the committed mode with the conversation's network lifecycle.
  // A controlled toolbar click cannot determine whether the host accepted the
  // transition. Recording each actual mode prevents repeat cleanup on rerender.
  useEffect(() => {
    const previous = previousMode.current;
    previousMode.current = mode;
    if (previous === 'conversation' && mode === 'command') {
      leaveConversation?.();
    }
  }, [mode, leaveConversation]);
}
