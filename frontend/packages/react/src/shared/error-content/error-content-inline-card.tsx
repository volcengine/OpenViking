import { type Ref, useState } from 'react';
import AlertCircleSvg from '../../../../icons/svg/empty/alert-circle.svg?react';
import { ErrorDetailsPanel, ErrorDetailsToggle } from './error-details.js';
import { TruncatedText } from './truncated-text.js';
import type { ErrorContentLabels, ErrorContentProps } from './types.js';

interface ErrorContentInlineCardProps extends Pick<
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

export function ErrorContentInlineCard({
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
}: ErrorContentInlineCardProps & { ref?: Ref<HTMLDivElement> }) {
  const [detailsOpen, setDetailsOpen] = useState(false);

  const cardIcon =
    illustration === null ? null : illustration === undefined ||
      typeof illustration === 'string' ? (
      <AlertCircleSvg
        className="ov-error-content__inline-card-icon"
        aria-hidden="true"
        focusable="false"
      />
    ) : (
      <span className="ov-error-content__inline-card-icon" aria-hidden="true">
        {illustration}
      </span>
    );

  return (
    <div
      ref={ref}
      role={role}
      style={style}
      className={[
        'ov-error-content',
        'ov-error-content--inline-card',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div className="ov-error-content__inline-card-main">
        <div className="ov-error-content__inline-card-body">
          <div className="ov-error-content__inline-card-head">
            {cardIcon}
            <TruncatedText
              className="ov-error-content__inline-card-title"
              tooltip={typeof title === 'string' ? title : undefined}
            >
              {title}
            </TruncatedText>
          </div>
          {description ? (
            <TruncatedText
              className="ov-error-content__inline-card-description"
              tooltip={
                typeof description === 'string' ? description : undefined
              }
            >
              {description}
            </TruncatedText>
          ) : null}
        </div>
        {trimmedDetails || actions ? (
          <div className="ov-error-content__inline-card-controls">
            {trimmedDetails ? (
              <ErrorDetailsToggle
                open={detailsOpen}
                labels={mergedLabels}
                onToggle={() => setDetailsOpen((current) => !current)}
              />
            ) : null}
            {actions ? (
              <div className="ov-error-content__inline-card-actions">
                {actions}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      {trimmedDetails && detailsOpen ? (
        <ErrorDetailsPanel details={trimmedDetails} labels={mergedLabels} />
      ) : null}
    </div>
  );
}
