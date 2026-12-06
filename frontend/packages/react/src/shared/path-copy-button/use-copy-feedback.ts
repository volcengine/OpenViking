import { useEffect, useMemo, useRef, useState } from 'react';

export const COPY_FEEDBACK_MS = 2000;

export function useCopyFeedback(source?: unknown) {
  const target = useMemo(() => ({ source }), [source]);
  const [result, setResult] = useState<{
    target: typeof target;
    status: 'copied' | 'failed';
  }>();
  const lifetime = useRef<
    | {
        target: typeof target;
        pending: boolean;
        timer?: ReturnType<typeof setTimeout>;
      }
    | undefined
  >(undefined);

  // Browser clipboard writes and feedback timers can outlive their target.
  // Tear down each target independently when it changes or the control unmounts.
  useEffect(() => {
    const current: NonNullable<typeof lifetime.current> = {
      target,
      pending: false,
    };
    lifetime.current = current;
    return () => {
      lifetime.current = undefined;
      clearTimeout(current.timer);
    };
  }, [target]);

  async function copy(write: () => boolean | Promise<boolean>) {
    const { current } = lifetime;
    if (current?.target !== target || current.pending) {
      return;
    }
    current.pending = true;
    clearTimeout(current.timer);
    setResult(undefined);
    let success = false;
    try {
      success = await write();
    } catch {
      // A rejected clipboard write uses the same in-place feedback.
    } finally {
      current.pending = false;
    }
    if (lifetime.current !== current) {
      return;
    }
    setResult({ target, status: success ? 'copied' : 'failed' });
    current.timer = setTimeout(() => setResult(undefined), COPY_FEEDBACK_MS);
  }

  return {
    copy,
    status: result?.target === target ? result.status : 'idle',
  } as const;
}
