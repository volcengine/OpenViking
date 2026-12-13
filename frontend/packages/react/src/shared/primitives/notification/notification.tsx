/** Adapted from Arco Design Notification (MIT), commit
 * 4e087a0fe7d5ae2f222fbce4a9518ba047b01772. See LICENSE.arco-design.
 */
import { getBuiltInLabels } from './built-in-labels.js';
import { useLocale } from '../../locale-context.js';
import type { ReactNode, Ref } from 'react';
import { mergeLabels } from '../../locale.js';
import { NoticeStack } from '../notice/notice-stack.js';
import type { NoticeListRenderInput } from '../notice/notice-stack.js';

type NoticeListRender = (_input: NoticeListRenderInput) => ReactNode;
import type { NotificationItem, NotificationOptions } from './types.js';

export function Notification({
  locale: localeProp,
  labels,
  renderList,
  ...props
}: NotificationOptions & {
  notices: NotificationItem[];
  onRemove: (_id: string) => void;
  container?: HTMLElement | null;
  contentRef?: Ref<HTMLDivElement>;
  /** 接管列表排布，例如堆叠。 Takes over the list layout, for example stacking. */
  renderList?: NoticeListRender;
}) {
  const locale = useLocale(localeProp);
  const text = mergeLabels(getBuiltInLabels(), labels);
  return (
    <NoticeStack
      {...props}
      {...(renderList ? { renderList } : {})}
      kind="notification"
      locale={locale}
      labels={text}
    />
  );
}
