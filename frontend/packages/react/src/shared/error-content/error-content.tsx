import type { Ref } from 'react';
import { useEffect } from 'react';
import {
  EMPTY_ILLUSTRATIONS,
  type EmptyIllustration,
} from '../empty-state/illustrated-empty.js';
import { useI18nRevision } from '../locale-context.js';
import { ErrorContentInlineCard } from './error-content-inline-card.js';
import { ErrorContentInline } from './error-content-inline.js';
import { ErrorDetails } from './error-details.js';
import { getErrorContentLabels } from './labels.js';
import type { ErrorContentProps } from './types.js';

function isBuiltInIllustration(value: unknown): value is EmptyIllustration {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(EMPTY_ILLUSTRATIONS, value)
  );
}

const isDev =
  typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production';

/**
 * 仅需错误标题。按需补充详情和操作，重试由宿主处理。
 * Displays a title with optional details and host actions.
 *
 * @example
 * ```tsx
 * import { ErrorContent } from '@openviking/react/components/error-content'
 * import '@openviking/react/components/error-content/style.css'
 *
 * function Demo() {
 *   return <ErrorContent title="Preview unavailable" />
 * }
 * ```
 */
export const ErrorContent = function ErrorContent({
  ref,
  title,
  description,
  illustration,
  size = 'default',
  role = 'alert',
  details,
  actions,
  labels,
  className,
  style,
}: ErrorContentProps & { ref?: Ref<HTMLDivElement> }) {
  useI18nRevision();
  const builtIn = getErrorContentLabels();

  useEffect(() => {
    if (
      isDev &&
      (size === 'inline' || size === 'inline-card') &&
      typeof illustration === 'string'
    ) {
      console.warn(
        `[ErrorContent] size="${size}" does not render built-in illustration "${illustration}". Pass a ReactNode icon or omit illustration.`,
      );
    }
  }, [size, illustration]);

  const trimmedDetails = details?.trim() ?? '';
  const mergedLabels = {
    details: labels?.details ?? builtIn.details,
    hideDetails: labels?.hideDetails ?? builtIn.hideDetails,
    detailsTitle: labels?.detailsTitle ?? builtIn.detailsTitle,
    copyDetails: labels?.copyDetails ?? builtIn.copyDetails,
    copied: labels?.copied ?? builtIn.copied,
    copyFailed: labels?.copyFailed ?? builtIn.copyFailed,
  };

  if (size === 'inline') {
    return (
      <ErrorContentInline
        ref={ref}
        title={title}
        description={description}
        illustration={illustration}
        role={role}
        actions={actions}
        className={className}
        style={style}
        trimmedDetails={trimmedDetails}
        mergedLabels={mergedLabels}
      />
    );
  }

  if (size === 'inline-card') {
    return (
      <ErrorContentInlineCard
        ref={ref}
        title={title}
        description={description}
        illustration={illustration}
        role={role}
        actions={actions}
        className={className}
        style={style}
        trimmedDetails={trimmedDetails}
        mergedLabels={mergedLabels}
      />
    );
  }

  const resolvedIllustration =
    illustration === undefined ? 'load-failed' : illustration;
  const BuiltInArt = isBuiltInIllustration(resolvedIllustration)
    ? EMPTY_ILLUSTRATIONS[resolvedIllustration]
    : null;

  return (
    <div
      ref={ref}
      role={role}
      style={style}
      data-illustration={
        BuiltInArt ? (resolvedIllustration as string) : undefined
      }
      className={['ov-error-content', `ov-error-content--${size}`, className]
        .filter(Boolean)
        .join(' ')}
    >
      {BuiltInArt ? (
        <BuiltInArt
          className="ov-error-content__art"
          aria-hidden="true"
          focusable="false"
        />
      ) : resolvedIllustration !== null ? (
        <div className="ov-error-content__custom-art" aria-hidden="true">
          {resolvedIllustration}
        </div>
      ) : null}
      <div className="ov-error-content__text">
        <p className="ov-error-content__title">{title}</p>
        {description ? (
          <p className="ov-error-content__description">{description}</p>
        ) : null}
      </div>
      {actions || trimmedDetails ? (
        <div className="ov-error-content__footer">
          {actions ? (
            <div className="ov-error-content__actions">{actions}</div>
          ) : null}
          {trimmedDetails ? (
            <ErrorDetails details={trimmedDetails} labels={mergedLabels} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
};
