/** Adapted from Arco Design _class/notice (MIT), commit
 * 4e087a0fe7d5ae2f222fbce4a9518ba047b01772. See LICENSE.arco-design.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import CloseIcon from '../../../../../icons/svg/viking-bot/remove.svg?react';
import type { ReactNode } from 'react';
import type { StackCard } from './use-stack-notices.js';
import { StatusIcon } from './status-icon.js';

export function Notice({
  notice,
  closeLabel,
  onRemove,
  active,
  kind,
  footer,
}: {
  active: boolean;
  kind: 'notification' | 'toast';
  notice: StackCard;
  closeLabel: string;
  onRemove: (_id: string) => void;
  /** 卡片底部的一条附加区域，例如堆叠时的「N 个更多通知」。 */
  footer?: ReactNode;
}) {
  const {
    id,
    stack,
    type,
    title,
    content,
    icon,
    showIcon = true,
    closable = true,
    closeIcon,
    className,
    style,
    duration = 3000,
    onDismiss,
    btn,
  } = notice;
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);
  const previousFocus = useRef<Element | null>(null);
  const setRoot = useCallback((node: HTMLDivElement | null) => {
    root.current = node;
    if (node) {
      previousFocus.current = node.ownerDocument.activeElement;
    }
  }, []);
  const dismiss = useCallback(() => {
    if (stack) return stack.dismiss(id);
    onDismiss?.();
    onRemove(id);
  }, [id, onDismiss, onRemove, stack]);
  // Coordinate browser hover/focus with the logical stack timer. Release a
  // pause when a visible card is folded or unmounted. Standalone notices own
  // their timer and clear it on the next change or unmount.
  const paused = hovered || focused || !active;
  useEffect(() => {
    if (stack) {
      if (!paused) return;
      stack.pause(id, true);
      return () => stack.pause(id, false);
    }
    if (paused || duration <= 0) return;
    const timer = window.setTimeout(dismiss, duration);
    return () => window.clearTimeout(timer);
  }, [stack, id, paused, duration, dismiss]);
  const close = () => {
    const element = root.current;
    if (element?.contains(document.activeElement)) {
      const buttons = element
        .closest(`.ov-${kind}-stack`)
        ?.querySelectorAll<HTMLButtonElement>(`.ov-${kind}__close`);
      const next = Array.from(buttons ?? []).find(
        (button) => !element.contains(button),
      );
      if (next) {
        next.focus();
      } else if (
        previousFocus.current instanceof HTMLElement &&
        previousFocus.current.isConnected
      ) {
        previousFocus.current.focus();
      }
    }
    dismiss();
  };
  return (
    <div
      ref={setRoot}
      className={[
        `ov-${kind}`,
        `ov-${kind}--${type}`,
        closable && `ov-${kind}--closable`,
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      style={style}
      aria-busy={type === 'loading' || undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setFocused(false);
        }
      }}
    >
      {showIcon &&
      (type !== 'normal' || (icon !== null && icon !== undefined)) ? (
        <span className={`ov-${kind}__icon`} aria-hidden="true">
          {icon ?? <StatusIcon type={type} />}
        </span>
      ) : null}
      <div className={`ov-${kind}__body`}>
        {title !== null && title !== undefined ? (
          <div className={`ov-${kind}__title`}>{title}</div>
        ) : null}
        <div className={`ov-${kind}__content`}>{content}</div>
        {btn !== null && btn !== undefined ? (
          <div className={`ov-${kind}__actions`}>{btn}</div>
        ) : null}
      </div>
      {closable ? (
        <button
          type="button"
          className={`ov-${kind}__close`}
          aria-label={closeLabel}
          onClick={close}
        >
          {closeIcon ?? <CloseIcon width={16} height={16} />}
        </button>
      ) : null}
      {footer ? <div className={`ov-${kind}__footer`}>{footer}</div> : null}
    </div>
  );
}
