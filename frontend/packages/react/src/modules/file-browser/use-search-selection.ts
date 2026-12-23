import { useRef, useState, useEffect, type RefObject } from 'react';
import { useTrack } from '../../shared/analytics/use-track.js';
import type { FileBrowserSearchProps } from './file-browser-search-types.js';

export function useSearchSelection(
  {
    open,
    activeUri,
    scope,
    identifyUri,
    onOpenResource,
    onClose,
  }: Pick<
    FileBrowserSearchProps,
    | 'open'
    | 'activeUri'
    | 'scope'
    | 'identifyUri'
    | 'onOpenResource'
    | 'onClose'
  >,
  inputRef: RefObject<HTMLInputElement | null>,
) {
  const track = useTrack();
  const opening = useRef<symbol | null>(null);
  const [selection, setSelection] = useState<{
    target: string;
    origin: string | null;
    scope: string;
  }>();
  // A controlled host may defer or decline the change. Wait for the committed
  // selection, independently of whether the tree can scroll to that row.
  useEffect(() => {
    if (!selection || !open) return;
    if (selection.scope !== scope) {
      setSelection(undefined);
      return;
    }
    if (activeUri && identifyUri(activeUri) === identifyUri(selection.target)) {
      setSelection(undefined);
      onClose();
    } else if (activeUri !== selection.origin) setSelection(undefined);
  }, [activeUri, identifyUri, selection, scope, open, onClose]);
  // Do not focus an old input or close a newer search after dismissal.
  useEffect(
    () => () => {
      opening.current = null;
    },
    [open, scope],
  );
  const openResult = (uri: string) => {
    if (opening.current) return;
    const intent = Symbol();
    opening.current = intent;
    setSelection(undefined);
    track('file_browser_search_result_select');
    const resume = () => {
      if (opening.current !== intent) return;
      inputRef.current?.focus();
      opening.current = null;
    };
    void onOpenResource(uri, (target) => {
      if (opening.current !== intent) return;
      opening.current = null;
      setSelection({ target, origin: activeUri, scope });
    }).then(resume, resume);
  };
  return openResult;
}
