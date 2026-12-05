import type { ReactNode } from 'react';

/** Show the complete read-only destination, wrapping long paths. */
export function TaskNoticeResult({
  description,
  uri,
}: {
  description?: ReactNode;
  uri: string;
}) {
  return (
    <div className="ov-console__task-result-summary">
      {description ? (
        <>
          <span className="ov-console__task-result-summary-label">
            {description}
          </span>{' '}
        </>
      ) : null}
      <span className="ov-console__task-result-summary-uri">{uri}</span>
    </div>
  );
}
