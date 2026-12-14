import { useRenderErrors } from './labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import { IllustratedEmpty } from '../../shared/empty-state/illustrated-empty.js';

import { useLocale } from '../../shared/locale-context.js';
import { LazyContent } from '../../shared/lazy-content.js';

import { resolveVikingBotLabels } from './labels.js';
import { toRenderItems } from './ark-adapter.js';
import type { VikingBotMessageListProps } from './types.js';

/** 重型视图按需加载，减少控制台首屏下载与解析开销。 */
const load = async () => {
  const { VikingBotMessageListView } =
    await import('./ark-message-list-view.js');
  return { default: VikingBotMessageListView };
};

const diamondPoints = [
  [1, 3],
  [2, 4],
  [3, 5],
  [4, 4],
  [5, 3],
  [4, 2],
  [3, 1],
  [2, 2],
];

export function VikingBotMessageListLoading({ label }: { label: string }) {
  return (
    <div
      className="ov-viking-bot__list ov-viking-bot__list--loading"
      role="status"
    >
      <span className="ov-viking-bot__loading-diamond" aria-hidden="true">
        {diamondPoints.map(([gridRow, gridColumn], index) => (
          <span
            key={`${gridRow}-${gridColumn}`}
            style={{ gridRow, gridColumn, animationDelay: `${index * 100}ms` }}
          />
        ))}
      </span>
      {label}
    </div>
  );
}

/** 消息列表。The message list. */
function VikingBotMessageListContent(props: VikingBotMessageListProps) {
  const locale = useLocale(props.locale);
  const labels = resolveVikingBotLabels(props.labels);
  const items = toRenderItems(props.messages, props.streaming);

  if (items.length === 0) {
    return (
      <div className="ov-viking-bot__empty">
        <IllustratedEmpty illustration="conversation" title={labels.empty} />
      </div>
    );
  }

  return (
    <LazyContent
      monitoringTarget="viking_bot_message_list_load"
      load={load}
      contentProps={{ ...props, locale }}
      fallback={<VikingBotMessageListLoading label={labels.loading} />}
    />
  );
}

/**
 * 只读消息时间线。需要输入和发送时使用 VikingBot。
 * Displays messages without an editor.
 *
 * @example
 * ```tsx
 * import { VikingBotMessageList } from '@openviking/react/components/viking-bot'
 * import '@openviking/react/components/viking-bot/style.css'
 *
 * function Demo() {
 *   return <VikingBotMessageList messages={[{ id: '1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }]} />
 * }
 * ```
 */
export function VikingBotMessageList(props: VikingBotMessageListProps) {
  const { slots, ...contentProps } = props;
  return (
    <ErrorBoundary
      monitoringRegion="message-list"
      fallback={slots?.errorFallback}
      message={useRenderErrors().list}
      locale={props.locale}
      resetKeys={[props.listKey]}
    >
      <VikingBotMessageListContent {...contentProps} />
    </ErrorBoundary>
  );
}
