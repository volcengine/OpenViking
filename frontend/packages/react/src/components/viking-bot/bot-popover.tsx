import { Popover } from '@arco-design/web-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { useViewActive } from '../../shared/view-activity.js';

export function BotPopover({
  label,
  trigger: renderTrigger,
  children,
  placement = 'bottom',
  alignment = 'end',
  onOpen,
  hover = false,
}: {
  label: string;
  trigger: (
    props: Pick<
      ButtonHTMLAttributes<HTMLButtonElement>,
      'aria-haspopup' | 'aria-controls' | 'aria-expanded'
    >,
  ) => ReactNode;
  children: (close: () => void) => ReactNode;
  placement?: 'top' | 'bottom';
  alignment?: 'start' | 'end';
  onOpen?: () => void;
  hover?: boolean;
}) {
  const active = useViewActive();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const visible = active && open;
  if (!active && open) setOpen(false);
  const close = () => {
    setOpen(false);
    anchor.current?.querySelector('button')?.focus();
  };

  // Focus the first control after Arco mounts the popup.
  useEffect(() => {
    if (!visible || hover) return;
    const frame = requestAnimationFrame(() =>
      (
        panel.current?.querySelector<HTMLElement>('input, button') ??
        panel.current
      )?.focus(),
    );
    return () => cancelAnimationFrame(frame);
  }, [visible, hover]);

  return (
    <Popover
      className="ov-viking-bot__popover-surface"
      position={
        placement === 'top'
          ? alignment === 'start'
            ? 'tl'
            : 'tr'
          : alignment === 'start'
            ? 'bl'
            : 'br'
      }
      trigger={hover ? ['hover', 'focus'] : 'click'}
      popupVisible={visible}
      onVisibleChange={(next) => {
        if (!active) return;
        setOpen(next);
        if (next && !open) onOpen?.();
      }}
      escToClose
      triggerProps={{ showArrow: false }}
      content={
        visible ? (
          <div
            ref={panel}
            className="ov-viking-bot__popover-content"
            id={id}
            role="dialog"
            tabIndex={-1}
            aria-label={label}
          >
            {children(close)}
          </div>
        ) : null
      }
    >
      <span ref={anchor} className="ov-viking-bot__popover-anchor">
        {renderTrigger({
          'aria-haspopup': 'dialog',
          'aria-controls': visible ? id : undefined,
          'aria-expanded': visible,
        })}
      </span>
    </Popover>
  );
}
