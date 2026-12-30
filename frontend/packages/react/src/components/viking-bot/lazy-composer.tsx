import type { Ref } from 'react';
import { useTextDraft } from '../../shared/use-text-draft.js';
import { ErrorNotification } from '../../shared/feedback/error-notification.js';
import { getBuiltInLabels } from '../../shared/feedback/built-in-labels.js';
import { useRenderErrors } from './labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import { LazyContent } from '../../shared/lazy-content.js';

import type {
  VikingBotComposerProps,
  ComposerViewProps,
  VikingBotComposerRef,
} from './types.js';

/** 重型视图按需加载，减少控制台首屏下载与解析开销。 */
const load = async () => {
  const { VikingBotComposerView } = await import('./viking-bot-composer.js');
  return { default: VikingBotComposerView };
};

export const ConversationComposer = function ConversationComposer({
  ref,
  slots,
  ...props
}: ComposerViewProps & { ref?: Ref<VikingBotComposerRef> }) {
  const draft = useTextDraft(props.value, props.onChange, props.onSend);
  return (
    <ErrorBoundary
      monitoringRegion="composer"
      fallback={slots?.errorFallback}
      message={useRenderErrors().composer}
    >
      <LazyContent
        monitoringTarget="viking_bot_composer_load"
        load={load}
        contentProps={{
          ...props,
          value: draft.value,
          onChange: draft.onChange,
          onSend: draft.onSubmit,
          slots,
          ref,
        }}
        fallback={
          <div className="ov-viking-bot__composer ov-viking-bot__composer--loading">
            {props.disabled && props.disabledReason ? (
              <p className="ov-viking-bot__composer-hint" role="status">
                {props.disabledReason}
              </p>
            ) : null}
          </div>
        }
      />
      {draft.failure && (
        <ErrorNotification
          title={getBuiltInLabels().requestFailed}
          error={draft.failure.error}
          identity={draft.failure}
        />
      )}
    </ErrorBoundary>
  );
};

/**
 * 只传 onSend 即可发送。异步返回 Promise，成功清空本地文本，失败可重试。附件与引用由宿主重置。
 * Use value and onChange to control the draft. Change the React key to isolate local drafts.
 *
 * @example
 * ```tsx
 * import { VikingBotComposer } from '@openviking/react/components/viking-bot'
 * import '@openviking/react/components/viking-bot/style.css'
 *
 * function Demo() {
 *   return <VikingBotComposer onSend={({ text }) => console.log(text)} />
 * }
 * ```
 */
export function VikingBotComposer({
  files,
  slots,
  status,
  ref,
  className,
  quickInputs,
  references,
  labels,
  onOpenUri,
  value,
  onChange,
  onSend,
}: VikingBotComposerProps & { ref?: Ref<VikingBotComposerRef> }) {
  return (
    <ConversationComposer
      ref={ref}
      className={className}
      quickInputs={quickInputs}
      references={references}
      labels={labels}
      onOpenUri={onOpenUri}
      value={value}
      onChange={onChange}
      onSend={onSend}
      sending={status === 'replying'}
      disabled={status === 'disabled' || (value !== undefined && !onChange)}
      attachments={files?.items}
      accept={files?.accept}
      onAddFiles={files?.onAddFiles}
      onRemoveAttachment={files?.onRemove}
      actions={slots?.actions}
      slots={slots}
    />
  );
}
