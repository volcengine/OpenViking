import { type Ref, useState } from 'react';
import { ErrorDetailsPanel, ErrorDetailsToggle } from './error-details.js';
import { TruncatedText } from './truncated-text.js';
import type { ErrorContentLabels, ErrorContentProps } from './types.js';

interface ErrorContentInlineProps extends Pick<
  ErrorContentProps,
  | 'title'
  | 'description'
  | 'illustration'
  | 'role'
  | 'actions'
  | 'className'
  | 'style'
> {
  trimmedDetails: string;
  mergedLabels: Required<ErrorContentLabels>;
}

export function ErrorContentInline({
  ref,
  title,
  description,
  illustration,
  role = 'alert',
  actions,
  className,
  style,
  trimmedDetails,
  mergedLabels,
}: ErrorContentInlineProps & { ref?: Ref<HTMLDivElement> }) {
  const [detailsOpen, setDetailsOpen] = useState(false);

  const inlineIcon =
    illustration === undefined ||
    illustration === null ||
    typeof illustration === 'string' ? null : (
      <span className="ov-error-content__inline-icon" aria-hidden="true">
        {illustration}
      </span>
    );

  const hasVisibleDescription = Boolean(description);
  const allTextExplicit =
    (title == null || typeof title === 'string') &&
    (!hasVisibleDescription || typeof description === 'string');
  const titleText = typeof title === 'string' ? title.trim() : '';
  const descriptionText =
    typeof description === 'string' ? description.trim() : '';
  const tooltipText = allTextExplicit
    ? [titleText, descriptionText].filter(Boolean).join(' — ') || undefined
    : undefined;

  return (
    <div
      ref={ref}
      role={role}
      style={style}
      className={['ov-error-content', 'ov-error-content--inline', className]
        .filter(Boolean)
        .join(' ')}
    >
      <div className="ov-error-content__inline-row">
        {inlineIcon}
        <TruncatedText
          className="ov-error-content__inline-text"
          tooltip={tooltipText}
          resolveTooltip={(el) =>
            Array.from(el.children)
              .map((child) => child.textContent?.trim() ?? '')
              .filter(Boolean)
              .join(' — ')
          }
        >
          <span>{title}</span>
          {description ? (
            <span className="ov-error-content__inline-description">
              {description}
            </span>
          ) : null}
        </TruncatedText>
        {trimmedDetails ? (
          <ErrorDetailsToggle
            open={detailsOpen}
            labels={mergedLabels}
            onToggle={() => setDetailsOpen((current) => !current)}
          />
        ) : null}
        {actions ? (
          <div className="ov-error-content__inline-actions">{actions}</div>
        ) : null}
      </div>
      {trimmedDetails && detailsOpen ? (
        <ErrorDetailsPanel details={trimmedDetails} labels={mergedLabels} />
      ) : null}
    </div>
  );
}
