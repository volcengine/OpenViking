import { createElement, type ReactNode } from 'react';
import { useConfig } from '@openviking/agentic-ui/config-provider';

type DirectoryHeadingProps = {
  className?: string;
  children?: ReactNode;
  node: {
    tagName?: string;
    properties: { id?: unknown };
  };
};

/** Keep sanitized explicit anchor IDs while retaining the renderer's heading layout. */
export function DirectoryHeading({
  className,
  children,
  node,
}: DirectoryHeadingProps) {
  const prefix = useConfig().getPrefixCls('markdown');
  const id = node.properties.id;
  return createElement(
    node.tagName || 'h1',
    {
      className: `${prefix}__heading${className ? ` ${className}` : ''}`,
      id: typeof id === 'string' ? id : undefined,
    },
    children,
  );
}
