import { Popover } from '@arco-design/web-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { useViewActive } from '../../shared/view-activity.js';
import { navigatePopoverTab } from './popover-tab-navigation.js';

/** Private non-modal popover shared by history and the reference toolbar. */
export function BotPopover({
  label,
  trigger: renderTrigger,
  children,
  placement = 'bottom',
  alignment = 'end',
  onOpen,
  hover = false,
  disabled = false,
}: {
  label: string;
  trigger: (props: ButtonHTMLAttributes<HTMLButtonElement>) => ReactNode;
  children: (close: () => void) => ReactNode;
  placement?: 'top' | 'bottom';
  alignment?: 'start' | 'end';
  onOpen?: () => void;
  hover?: boolean;
  disabled?: boolean;
}) {
  const active = useViewActive();
  const visible = active && !disabled;
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const id = useId();
  if (!visible && open) setOpen(false);
  const isOpen = visible && open;
  const position =
    placement === 'top'
      ? alignment === 'start'
        ? 'tl'
        : 'tr'
      : alignment === 'start'
        ? 'bl'
        : 'br';
  const changeOpen = (next: boolean) => {
    if (!visible && next) return;
    setOpen(next);
    if (next && !open) onOpen?.();
  };
  const close = () => {
    setOpen(false);
    if (visible) anchor.current?.querySelector('button')?.focus();
  };
  // Effect necessity: focus the newly committed popup DOM; the opening event runs
  // before React mounts its children.
  useEffect(() => {
    if (!isOpen || hover) return;
    (
      surface.current?.querySelector<HTMLElement>('input, button') ??
      surface.current
    )?.focus();
  }, [isOpen, hover]);
  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (hover && isOpen) {
      navigatePopoverTab(event, anchor.current, surface.current, close);
    }
    if (isOpen && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };
  return (
    <span
      className="ov-viking-bot__popover-anchor"
      ref={anchor}
      onKeyDownCapture={hover ? handleKeyDown : undefined}
    >
      <Popover
        trigger={hover ? ['hover', 'focus', 'click'] : 'click'}
        position={position}
        unmountOnExit
        disabled={!visible}
        popupVisible={isOpen}
        onVisibleChange={changeOpen}
        className={`ov-viking-bot__popover ov-viking-bot__popover-content ov-viking-bot__popover--${placement}`}
        triggerProps={{
          escToClose: true,
          mouseLeaveDelay: 100,
        }}
        content={
          <div
            ref={surface}
            id={id}
            role="dialog"
            tabIndex={-1}
            aria-label={label}
            onKeyDownCapture={handleKeyDown}
          >
            {isOpen ? children(close) : null}
          </div>
        }
      >
        <span>
          {renderTrigger({
            'aria-haspopup': 'dialog',
            'aria-controls': isOpen ? id : undefined,
            'aria-expanded': isOpen,
          })}
        </span>
      </Popover>
    </span>
  );
}
