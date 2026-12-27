import { Tooltip } from '@arco-design/web-react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

export function TruncatedText({
  className,
  tooltip,
  resolveTooltip,
  children,
}: {
  className: string;
  tooltip?: string;
  resolveTooltip?: (element: HTMLSpanElement) => string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [resolvedTooltip, setResolvedTooltip] = useState('');
  const [clipped, setClipped] = useState(false);
  const [open, setOpen] = useState(false);
  // 检查实际排版，仅给被截断的文字提供键盘停靠点。
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const overflows = el.scrollWidth > el.clientWidth;
      setClipped(overflows);
      if (!overflows) setOpen(false);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [children]);
  const explicitTooltip = tooltip?.trim() || undefined;

  return (
    <Tooltip
      content={explicitTooltip ?? resolvedTooltip}
      trigger={['hover', 'focus']}
      triggerProps={{ mouseEnterDelay: 0 }}
      disabled={!clipped}
      popupVisible={clipped && open}
      onVisibleChange={(visible) => {
        if (!visible) {
          setOpen(false);
          return;
        }
        const el = ref.current;
        if (!el || el.scrollWidth <= el.clientWidth) {
          setOpen(false);
          return;
        }
        const text =
          explicitTooltip ??
          (resolveTooltip ? resolveTooltip(el) : el.textContent)?.trim() ??
          '';
        setResolvedTooltip(text);
        setOpen(Boolean(text));
      }}
    >
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users need the full text when it is clipped. */}
      <span ref={ref} tabIndex={clipped ? 0 : undefined} className={className}>
        {children}
      </span>
    </Tooltip>
  );
}
