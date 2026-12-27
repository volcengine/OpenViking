import { useEffect, useRef, useState } from 'react';

/** Release the pending save continuation when its tab leaves or unmounts. */
export function useFilePreviewVersionNote(activeTabKey: string) {
  const [versionNoteKey, setVersionNoteKey] = useState<string>();
  const noteRequest = useRef<{
    key: string;
    resolve: (note: string | undefined) => void;
  }>(undefined);
  // A save awaits this promise outside React. Controlled navigation or unmount
  // has no click handler; cleanup resolves only the departing tab's continuation.
  useEffect(
    () => () => {
      if (noteRequest.current?.key !== activeTabKey) return;
      noteRequest.current.resolve(undefined);
      noteRequest.current = undefined;
    },
    [activeTabKey],
  );
  return {
    noteRequest,
    versionNoteKey,
    setVersionNoteKey,
    finishVersionNote: (note?: string) => {
      noteRequest.current?.resolve(note);
      noteRequest.current = undefined;
      setVersionNoteKey(undefined);
    },
  };
}
