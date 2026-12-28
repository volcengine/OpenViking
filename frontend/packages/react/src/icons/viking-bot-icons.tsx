import type { SVGProps } from 'react';
import Bulb from '../../../icons/svg/viking-bot/bulb.svg?react';
import Book from '../../../icons/svg/viking-bot/book.svg?react';
import Video from '../../../icons/svg/viking-bot/video.svg?react';
import Report from '../../../icons/svg/viking-bot/report.svg?react';
import History from '../../../icons/svg/file-preview/history.svg?react';
import NewSession from '../../../icons/svg/viking-bot/new-session.svg?react';
import Remove from '../../../icons/svg/viking-bot/remove.svg?react';
import Tool from '../../../icons/svg/viking-bot/tool.svg?react';
import ContextFolder from '../../../icons/svg/viking-bot/context-folder.svg?react';
import ContextClose from '../../../icons/svg/viking-bot/context-close.svg?react';

const icons = {
  bulb: Bulb,
  book: Book,
  video: Video,
  report: Report,
  history: History,
  newSession: NewSession,
  remove: Remove,
  tool: Tool,
  contextFolder: ContextFolder,
  contextClose: ContextClose,
};
export type VikingBotIconName =
  | 'bulb'
  | 'book'
  | 'video'
  | 'report'
  | 'history'
  | 'newSession'
  | 'remove'
  | 'tool'
  | 'contextFolder'
  | 'contextClose';

/**
 * 使用 name 枚举选图，独立语义图标提供可访问名称。
 * Choose a named icon and label it when meaningful.
 *
 * @example
 * ```tsx
 * import { VikingBotIcon } from '@openviking/react/icons'
 *
 * function Demo() {
 *   return <VikingBotIcon name="book" aria-label="Notes" />
 * }
 * ```
 */
export function VikingBotIcon({
  name,
  'aria-label': ariaLabel,
  ...props
}: SVGProps<SVGSVGElement> & {
  /** 内置图标名。Built-in icon name. */
  name: VikingBotIconName;
}) {
  const Icon = icons[name];
  return (
    <Icon
      width={name === 'history' ? 12.667 : 16}
      height={name === 'history' ? 12.667 : 16}
      aria-hidden={ariaLabel ? undefined : true}
      aria-label={ariaLabel}
      focusable="false"
      {...props}
    />
  );
}
