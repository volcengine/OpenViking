import { useEffect, useRef, useState } from 'react';
import type { FilePreviewFileTab } from '../types.js';

type LoadGallery = NonNullable<FilePreviewFileTab['loadImageGallery']>;
type Entries = Awaited<ReturnType<LoadGallery>>;

export function useImageGallery(
  imageKey: string,
  url: string,
  fileName: string,
  loadGallery: LoadGallery | undefined,
) {
  const request = useRef<AbortController | undefined>(undefined);
  const objectUrl = useRef<string | undefined>(undefined);
  const [entries, setEntries] = useState<Entries>([]);
  const [active, setActive] = useState<{ index: number; src: string }>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  function releaseUrl() {
    if (objectUrl.current) {
      URL.revokeObjectURL(objectUrl.current);
      objectUrl.current = undefined;
    }
  }

  useEffect(
    () => () => {
      request.current?.abort();
      releaseUrl();
    },
    [],
  );

  function startRequest() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    return controller.signal;
  }

  const reset = () => {
    request.current?.abort();
    releaseUrl();
    setEntries([]);
    setActive(undefined);
    setPending(false);
    setFailed(false);
  };

  const open = () => {
    if (!loadGallery) {
      return;
    }
    const signal = startRequest();
    void loadGallery(signal).then(
      (images) => {
        if (signal.aborted) {
          return;
        }
        const exact = images.findIndex((entry) => entry.key === imageKey);
        const index =
          exact >= 0
            ? exact
            : images.findIndex((entry) => entry.name === fileName);
        if (index >= 0) {
          setEntries(images);
          setActive({ index, src: url });
        }
      },
      () => {
        if (!signal.aborted) {
          setFailed(true);
        }
      },
    );
  };

  const step = async (index: number) => {
    const entry = entries[index];
    if (!entry) {
      return;
    }
    const signal = startRequest();
    setPending(true);
    setFailed(false);
    try {
      const blob =
        entry.key === imageKey ? undefined : await entry.load(signal);
      if (signal.aborted) {
        return;
      }
      releaseUrl();
      objectUrl.current = blob ? URL.createObjectURL(blob) : undefined;
      setActive({ index, src: objectUrl.current ?? url });
    } catch {
      if (!signal.aborted) {
        setFailed(true);
      }
    } finally {
      if (!signal.aborted) {
        setPending(false);
      }
    }
  };

  const index = active?.index ?? -1;
  return {
    open,
    reset,
    src: active?.src ?? url,
    name: entries[index]?.name,
    hasNavigation: entries.length > 1,
    previous: !pending && index > 0 ? () => void step(index - 1) : undefined,
    next:
      !pending && index >= 0 && index < entries.length - 1
        ? () => void step(index + 1)
        : undefined,
    pending,
    failed,
    markFailed: () => setFailed(true),
  };
}
