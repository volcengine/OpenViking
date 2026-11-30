import { forwardRef, type AnchorHTMLAttributes } from 'react';

import { getResourceLinkHref } from '../resource-uri.js';

interface ResourceLinkProps extends Omit<
  AnchorHTMLAttributes<HTMLAnchorElement>,
  'href' | 'onClick'
> {
  uri?: string;
  disabled?: boolean;
  onOpenUri?: (_uri: string) => void;
}

/** Let the host open a resource while exposing a native link to the user. */
export const ResourceLink = forwardRef<HTMLAnchorElement, ResourceLinkProps>(
  function ResourceLink(
    { uri, disabled, onOpenUri, className, children, ...props },
    ref,
  ) {
    const href = disabled || !onOpenUri ? undefined : getResourceLinkHref(uri);
    return (
      <a
        {...props}
        ref={ref}
        className={
          className ? `ov-resource-link ${className}` : 'ov-resource-link'
        }
        href={href}
        onClick={
          href && uri && onOpenUri
            ? (event) => {
                event.preventDefault();
                onOpenUri(uri);
              }
            : undefined
        }
      >
        {children}
      </a>
    );
  },
);
