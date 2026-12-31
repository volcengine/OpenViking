import { ResizeBox } from '@arco-design/web-react';
import type { ReactNode } from 'react';

import { clampResizableSize } from './clamp-resizable-size.js';
import type { useFileBrowserLayout } from './use-file-browser-layout.js';

interface FileBrowserTreePanelProps {
  children: ReactNode;
  stacked: boolean;
  divider: ReturnType<typeof useFileBrowserLayout>['divider'];
  resizeLabel: string;
}

export function FileBrowserTreePanel({
  children,
  stacked,
  divider,
  resizeLabel,
}: FileBrowserTreePanelProps) {
  if (!divider) {
    return <div className="ov-file-browser__tree">{children}</div>;
  }
  return (
    <ResizeBox
      key={divider.orientation}
      className="ov-file-browser__tree"
      width={stacked ? undefined : divider.value}
      height={stacked ? divider.value : undefined}
      directions={[stacked ? 'bottom' : 'right']}
      onMoving={(_, size) =>
        divider.onResize(
          clampResizableSize(
            stacked ? size.height : size.width,
            divider.min,
            divider.max,
          ),
        )
      }
      resizeTriggers={{
        [stacked ? 'bottom' : 'right']: (
          // A focusable ARIA separator supports keyboard resizing.
          /* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */
          <span
            role="separator"
            tabIndex={0}
            className="ov-file-browser__resizer"
            aria-label={resizeLabel}
            aria-orientation={divider.orientation}
            aria-valuemin={divider.min}
            aria-valuemax={divider.max}
            aria-valuenow={divider.value}
            onKeyDown={(event) => {
              const decrease = stacked ? 'ArrowUp' : 'ArrowLeft';
              const increase = stacked ? 'ArrowDown' : 'ArrowRight';
              const next = {
                [decrease]: divider.value - 16,
                [increase]: divider.value + 16,
                Home: divider.min,
                End: divider.max,
              }[event.key];
              if (next === undefined) {
                return;
              }
              event.preventDefault();
              event.stopPropagation();
              divider.onResize(
                clampResizableSize(next, divider.min, divider.max),
              );
            }}
          />
          /* eslint-enable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */
        ),
      }}
    >
      {children}
    </ResizeBox>
  );
}
