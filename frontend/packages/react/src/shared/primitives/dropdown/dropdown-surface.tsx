import { useCallback, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useOverlayPosition } from '../overlay/use-overlay-position.js';
import { usePortalTheme } from '../tooltip/use-portal-theme.js';
import type { DropdownProps } from './types.js';

export function DropdownSurface({
  anchor,
  placement = 'bottom',
  alignment,
  className,
  onReady,
  style,
  matchAnchorWidth,
  surfaceRef: externalSurface,
  portalContainer,
  children,
}: Pick<DropdownProps, 'placement' | 'alignment' | 'className' | 'children'> & {
  anchor: RefObject<HTMLElement | null>;
  onReady: () => void;
  style?: CSSProperties;
  matchAnchorWidth?: boolean;
  surfaceRef?: RefObject<HTMLDivElement | null>;
  portalContainer?: HTMLElement;
}) {
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  usePortalTheme(true, anchor, surface);
  const position = useOverlayPosition(
    true,
    anchor,
    surface,
    placement,
    alignment,
  );
  const surfaceRef = useCallback(
    (node: HTMLDivElement | null) => {
      setSurface(node);
      if (externalSurface) externalSurface.current = node;
      // Promote the committed DOM before focusing items, including inside a modal.
      // Removal automatically releases the browser's top-layer entry.
      if (node) {
        node.showPopover?.();
        onReady();
      }
    },
    [onReady, externalSurface],
  );
  return createPortal(
    <div
      ref={surfaceRef}
      popover="manual"
      className={['ov-popover', 'ov-dropdown', className]
        .filter(Boolean)
        .join(' ')}
      data-placement={position.placement}
      style={{
        top: position.top,
        left: position.left,
        minWidth: matchAnchorWidth
          ? `min(${position.anchorWidth ?? 0}px, calc(100vw - 16px))`
          : undefined,
        ...style,
      }}
    >
      {children}
    </div>,
    portalContainer ??
      // ScopedModal keeps its focus lock inside the outer dialog node.
      anchor.current?.closest('.ov-dialog-content, [role="dialog"]') ??
      document.body,
  );
}
