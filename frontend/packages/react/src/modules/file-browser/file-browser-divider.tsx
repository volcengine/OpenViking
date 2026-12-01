import { ResizableHandle } from '../../shared/primitives/resizable/index.js';
import type { useFileBrowserLayout } from './use-file-browser-layout.js';

export function FileBrowserDivider({
  divider,
  label,
}: {
  divider: ReturnType<typeof useFileBrowserLayout>['divider'];
  label: string;
}) {
  if (!divider) return null;
  return (
    <ResizableHandle
      key={divider.orientation}
      {...divider}
      label={label}
      className="ov-file-browser__resizer"
    />
  );
}
