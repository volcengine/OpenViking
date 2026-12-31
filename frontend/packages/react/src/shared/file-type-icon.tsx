import type { ReactNode } from 'react';

import {
  getFileTypeColor,
  getFileTypeIcon,
  resolveFileTypeIconKey,
} from '../icons/file-type-icon.js';

export interface RenderFileTypeIconOptions {
  size?: number;
  className?: string;
}

/**
 * 文件树与各选择器共用的文件类型图标渲染：按原始文件名匹配图形与 `--ov-ui-*`
 * 明暗色变量，避免不同入口退回通用兜底图标或耦合文件树私有样式。
 */
export function renderFileTypeIcon(
  name: string,
  options?: RenderFileTypeIconOptions,
): ReactNode {
  const Icon = getFileTypeIcon(name);
  const key = resolveFileTypeIconKey(name);
  const size = options?.size ?? 16;
  const light = getFileTypeColor(key, 'light');
  const dark = getFileTypeColor(key, 'dark');
  const style: Record<string, string> = {};
  if (light !== 'currentColor') {
    style['--ov-ui-file-type-icon-light'] = light;
  }
  if (dark !== 'currentColor') {
    style['--ov-ui-file-type-icon-dark'] = dark;
  }
  const className = options?.className
    ? `ov-ui-file-type-icon ${options.className}`
    : 'ov-ui-file-type-icon';
  return (
    <Icon
      className={className}
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
      style={Object.keys(style).length > 0 ? style : undefined}
    />
  );
}
