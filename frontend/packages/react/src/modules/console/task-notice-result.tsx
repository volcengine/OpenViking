import { Fragment, type ReactNode } from 'react';

/** Show the complete read-only destination, wrapping long paths at slash boundaries. */
export function TaskNoticeResult({
  description,
  uri,
}: {
  description?: ReactNode;
  uri: string;
}) {
  const segments = uri.split(/(?<=\/)(?!\/|$)/);
  return (
    <div className="ov-console__task-result-summary">
      {description ? (
        <>
          <span className="ov-console__task-result-summary-label">
            {description}
          </span>{' '}
        </>
      ) : null}
      <span className="ov-console__task-result-summary-uri">
        {segments.map((segment, index) => (
          <Fragment key={index}>
            {index > 0 ? <wbr /> : null}
            {segment}
          </Fragment>
        ))}
      </span>
    </div>
  );
}
