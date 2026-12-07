import { getBuiltInLabels } from './built-in-labels.js';
import { Button } from '@arco-design/web-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { OvClientError } from '../../client/errors.js';
import type { Locale } from '../locale.js';

import { CheckIcon, CopyIcon } from '../../icons/index.js';
import { COPY_FEEDBACK_MS } from '../path-copy-button/use-copy-feedback.js';

export function CopyError({
  error,
  identity,
}: {
  error?: unknown;
  identity: unknown;
  locale: Locale;
}) {
  const text = getBuiltInLabels();
  const target = useMemo(() => ({ identity, error }), [identity, error]);
  const [result, setResult] = useState<{
    target: typeof target;
    message: string;
    copied: boolean;
  }>();
  const lifetime = useRef<
    | {
        target: typeof target;
        pending: boolean;
        lastMessage: string;
        timer?: ReturnType<typeof setTimeout>;
      }
    | undefined
  >(undefined);
  // Clipboard writes and timers started by a click can outlive the error that
  // owns them. Invalidate late writes and cancel the timer on replacement or unmount.
  useEffect(() => {
    const current: NonNullable<typeof lifetime.current> = {
      target,
      pending: false,
      lastMessage: '',
    };
    lifetime.current = current;
    return () => {
      lifetime.current = undefined;
      clearTimeout(current.timer);
    };
  }, [target]);
  const copy = async (button: HTMLButtonElement) => {
    const { current } = lifetime;
    if (current?.target !== target || current.pending) {
      return;
    }
    current.pending = true;
    clearTimeout(current.timer);
    setResult(undefined);
    const notice = button.closest('.arco-notification');
    const read = (selector: string) => {
      const element = notice?.querySelector<HTMLElement>(selector);
      return element?.innerText ?? element?.textContent ?? '';
    };
    const parts = [
      read('.arco-notification-title'),
      read('.arco-notification-content'),
    ];
    if (error instanceof OvClientError) {
      parts.push(`${text.code}: ${error.code}`);
      if (error.statusCode !== undefined) {
        parts.push(`${text.statusCode}: ${error.statusCode}`);
      }
      if (error.requestId) {
        parts.push(`${text.requestId}: ${error.requestId}`);
      }
    }
    let copied = false;
    try {
      await navigator.clipboard.writeText(
        parts.filter((part) => part.trim()).join('\n'),
      );
      copied = true;
    } catch {
      // Keep a clipboard rejection local to this button.
    } finally {
      current.pending = false;
    }
    if (lifetime.current !== current) {
      return;
    }
    const label = copied ? text.copied : text.copyFailed;
    const message = label === current.lastMessage ? `${label}\u00a0` : label;
    current.lastMessage = message;
    setResult({ target, message, copied });
    current.timer = setTimeout(() => setResult(undefined), COPY_FEEDBACK_MS);
  };
  const feedback = result?.target === target ? result : undefined;
  const Icon = feedback?.copied ? CheckIcon : CopyIcon;
  return (
    <span className="ov-error-notification__copy">
      <Button
        size="small"
        type="text"
        className="ov-inline-button"
        aria-label={text.copyError}
        icon={<Icon width={14} height={14} aria-hidden="true" />}
        onClick={(event) =>
          event.currentTarget instanceof HTMLButtonElement &&
          void copy(event.currentTarget)
        }
      >
        <span role="status">{feedback?.message ?? text.copyError}</span>
      </Button>
    </span>
  );
}
