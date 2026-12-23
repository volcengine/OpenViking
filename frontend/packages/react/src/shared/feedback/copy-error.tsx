import { getBuiltInLabels } from './built-in-labels.js';
import { Button } from '@arco-design/web-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Locale } from '../locale.js';

import { CheckIcon, CopyIcon } from '../../icons/index.js';
import { writeTextToClipboard } from '../clipboard.js';
import { COPY_FEEDBACK_MS } from '../path-copy-button/use-copy-feedback.js';
import { readErrorDiagnostics } from './error-diagnostics.js';

export { readErrorDiagnostics } from './error-diagnostics.js';
export type { ErrorDiagnostics } from './error-diagnostics.js';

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
    const notice = button.closest('.ov-notification');
    const read = (selector: string) => {
      const element = notice?.querySelector<HTMLElement>(selector);
      return element?.innerText ?? element?.textContent ?? '';
    };
    const bodyText =
      read('.ov-error-notification__body') || read('.ov-notification__content');
    const parts = [read('.ov-notification__title'), bodyText];
    const rendered = parts.join('\n');
    const diagnostics = readErrorDiagnostics(error, rendered);
    if (diagnostics.code && !rendered.includes(diagnostics.code)) {
      parts.push(`${text.code}: ${diagnostics.code}`);
    }
    if (diagnostics.statusCode !== undefined) {
      parts.push(`${text.statusCode}: ${diagnostics.statusCode}`);
    }
    if (diagnostics.requestId && !rendered.includes(diagnostics.requestId)) {
      parts.push(`${text.requestId}: ${diagnostics.requestId}`);
    }
    if (diagnostics.logId && !rendered.includes(diagnostics.logId)) {
      parts.push(`Log ID: ${diagnostics.logId}`);
    }
    let copied = false;
    try {
      await writeTextToClipboard(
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
