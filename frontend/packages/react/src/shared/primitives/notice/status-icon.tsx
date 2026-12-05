import type { NoticeType } from './types.js';
import { LoadingIcon } from '../loading-icon/loading-icon.js';
import CheckCircleFill from '../../../../../icons/svg/notice/check-circle-fill.svg?react';

/** Status symbols for the notification variants. */
export function StatusIcon({ type }: { type: NoticeType }) {
  if (type === 'loading') {
    return <LoadingIcon variant="comet" className="ov-notice__loading-icon" />;
  }
  if (type === 'success') {
    return <CheckCircleFill width={20} height={20} />;
  }
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      aria-hidden="true"
    >
      {type === 'warning' ? (
        <path d="M12 3 23 21H1Z" fill="currentColor" />
      ) : (
        <circle cx="12" cy="12" r="10" fill="currentColor" />
      )}
      <g
        className="ov-notice__icon-mark"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {type === 'error' ? (
          <path d="m8 8 8 8m0-8-8 8" />
        ) : type === 'warning' ? (
          <path d="M12 10v4m0 3v.1" />
        ) : (
          <path d="M12 11v6m0-10v.1" />
        )}
      </g>
    </svg>
  );
}
