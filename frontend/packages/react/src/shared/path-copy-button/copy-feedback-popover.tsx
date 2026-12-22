import { Popover } from '@arco-design/web-react';
import {
  cloneElement,
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type HTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
} from 'react';
import { useCopyFeedbackLayout } from './use-copy-feedback-layout.js';

const layerSelector = '.arco-modal, .arco-drawer, [data-ov-popover-layer]';

export function CopyFeedbackPopover({
  children,
  label,
  feedback,
  disabled = false,
}: {
  children: ReactElement<HTMLAttributes<HTMLElement>>;
  label: string;
  feedback?: string;
  disabled?: boolean;
}) {
  const hasFeedback = feedback !== undefined;
  const anchor = useRef<HTMLElement | null>(null);
  const statusRef = useRef<HTMLSpanElement>(null);
  const contentRef = useCopyFeedbackLayout(anchor);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [previousFeedback, setPreviousFeedback] = useState(feedback);
  if (previousFeedback !== feedback) {
    setPreviousFeedback(feedback);
    if (feedback !== undefined) {
      setDismissed(false);
      setRetrying(false);
    } else if (!retrying) {
      setDismissed(true);
      setHoverOpen(false);
      setKeyboardFocus(false);
    }
  }
  const popupVisible =
    !disabled &&
    !dismissed &&
    (hasFeedback || retrying || keyboardFocus || hoverOpen);
  // Escape cancels the hint before the owning dialog. Capture it at the layer
  // once focus has left the copy button, so the first press only hides the hint.
  useEffect(() => {
    const layer = statusRef.current?.closest<HTMLElement>(layerSelector);
    if (!popupVisible || !layer) {
      return;
    }
    const dismiss = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      const owner =
        event.target instanceof Element
          ? event.target.closest(layerSelector)
          : null;
      if (owner !== layer) {
        return;
      }
      event.stopPropagation();
      setDismissed(true);
    };
    layer.addEventListener('keydown', dismiss, true);
    return () => layer.removeEventListener('keydown', dismiss, true);
  }, [popupVisible]);
  return (
    <>
      <span
        ref={statusRef}
        className="ov-path-copy-status"
        role={hasFeedback || !disabled ? 'status' : undefined}
      >
        {feedback}
      </span>
      <Popover
        position="top"
        trigger="hover"
        unmountOnExit
        popupVisible={popupVisible}
        onVisibleChange={(next) => {
          if (!disabled) setHoverOpen(next);
        }}
        getPopupContainer={(node) =>
          node.closest<HTMLElement>(layerSelector) ?? document.body
        }
        className="ov-path-copy-popover-surface"
        triggerProps={{ mouseEnterDelay: 0, mouseLeaveDelay: 0 }}
        content={
          popupVisible ? (
            <div
              className={`ov-path-copy-popover ${hasFeedback ? 'ov-path-copy-feedback' : 'ov-path-copy-hint'}`}
              role={hasFeedback ? undefined : 'tooltip'}
              aria-hidden={hasFeedback || undefined}
            >
              <span ref={contentRef} className="ov-path-copy-popover__text">
                <span>{feedback ?? label}</span>
              </span>
            </div>
          ) : (
            <span />
          )
        }
      >
        {cloneElement(children, {
          onMouseEnter: (event: MouseEvent<HTMLElement>) => {
            anchor.current = event.currentTarget;
            setDismissed(false);
            children.props.onMouseEnter?.(event);
          },
          onFocus: (event: FocusEvent<HTMLElement>) => {
            anchor.current = event.currentTarget;
            setDismissed(false);
            setKeyboardFocus(event.currentTarget.matches(':focus-visible'));
            children.props.onFocus?.(event);
          },
          onBlur: (event: FocusEvent<HTMLElement>) => {
            setKeyboardFocus(false);
            children.props.onBlur?.(event);
          },
          onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
            if (event.key === 'Escape' && popupVisible) {
              event.stopPropagation();
              setDismissed(true);
              return;
            }
            children.props.onKeyDown?.(event);
          },
          onClick: (event: MouseEvent<HTMLElement>) => {
            anchor.current = event.currentTarget;
            if (hasFeedback) {
              setRetrying(true);
            }
            setDismissed(false);
            children.props.onClick?.(event);
          },
        })}
      </Popover>
    </>
  );
}
