import type { Ref } from 'react';
import { Empty } from '@arco-design/web-react';
import { type ReactNode } from 'react';

import Documents from '../../../../icons/svg/empty/documents.svg?react';
import Chart from '../../../../icons/svg/empty/chart.svg?react';
import Conversation from '../../../../icons/svg/empty/conversation.svg?react';
import Crash from '../../../../icons/svg/empty/crash.svg?react';
import Folder from '../../../../icons/svg/empty/folder.svg?react';
import Forbidden from '../../../../icons/svg/empty/forbidden.svg?react';
import LoadFailed from '../../../../icons/svg/empty/load-failed.svg?react';
import NetworkError from '../../../../icons/svg/empty/network-error.svg?react';
import People from '../../../../icons/svg/empty/people.svg?react';
import Unavailable from '../../../../icons/svg/empty/unavailable.svg?react';
import Search from '../../../../icons/svg/file-browser/search-empty.svg?react';
import Tray from '../../../../icons/svg/console/history-empty.svg?react';

export const EMPTY_ILLUSTRATIONS = {
  chart: Chart,
  documents: Documents,
  conversation: Conversation,
  crash: Crash,
  folder: Folder,
  forbidden: Forbidden,
  'load-failed': LoadFailed,
  'network-error': NetworkError,
  people: People,
  search: Search,
  tray: Tray,
  unavailable: Unavailable,
};

export type EmptyIllustration = keyof typeof EMPTY_ILLUSTRATIONS;

/**
 * 空态：插画在上、文案在下，整体居中。`compact` 用在浮层、树和卡片这类小区域。
 *
 * An empty state with artwork above the copy, centred.
 * `compact` fits popovers, trees and cards. A failure passes `role="alert"` so it is
 * announced at once, and `action` holds its recovery control.
 */
export const IllustratedEmpty = function IllustratedEmpty({
  ref,
  illustration,
  title,
  description,
  action,
  role = 'status',
  size = 'default',
  className,
}: {
  illustration: EmptyIllustration;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  role?: 'status' | 'alert';
  size?: 'default' | 'compact';
  className?: string;
} & { ref?: Ref<HTMLDivElement> }) {
  const Art = EMPTY_ILLUSTRATIONS[illustration];
  return (
    <div
      ref={ref}
      className={['ov-empty', `ov-empty--${size}`, className]
        .filter(Boolean)
        .join(' ')}
      data-illustration={illustration}
      role={role}
    >
      <Empty
        icon={
          <Art className="ov-empty__art" aria-hidden="true" focusable="false" />
        }
        description={
          <div className="ov-empty__text">
            <p className="ov-empty__title">{title}</p>
            {description ? (
              <p className="ov-empty__description">{description}</p>
            ) : null}
          </div>
        }
      />
      {action}
    </div>
  );
};
