import { Button, Tooltip } from '@arco-design/web-react';

import type { SenderProps } from '@openviking/agentic-ui/sender';
import { useId, type ButtonHTMLAttributes, type MouseEvent } from 'react';
import SendSvg from '../../../../icons/svg/viking-bot/send.svg?react';
import AttachSvg from '../../../../icons/svg/viking-bot/attach.svg?react';

import { useViewActive } from '../../shared/view-activity.js';

type SubmitProps = Parameters<NonNullable<SenderProps['renderSubmit']>>[0];

export function VikingBotSubmitActions({
  props,
  streaming,
  canSteer,
  onCancel,
  labels,
}: {
  props: SubmitProps;
  streaming?: boolean;
  canSteer?: boolean;
  onCancel?: () => void;
  labels: { send: string; stop: string };
}) {
  if (!streaming) {
    return <VikingBotSubmit {...props} sending={false} label={labels.send} />;
  }
  if (!canSteer) {
    return onCancel ? (
      <VikingBotSubmit
        {...props}
        sending
        onStop={onCancel}
        label={labels.stop}
      />
    ) : (
      <VikingBotSubmit
        {...props}
        sending={false}
        disabled
        label={labels.send}
      />
    );
  }
  return (
    <div className="ov-viking-bot__submit-actions">
      {onCancel ? (
        <VikingBotSubmit sending onStop={onCancel} label={labels.stop} />
      ) : null}
      <VikingBotSubmit {...props} sending={false} label={labels.send} />
    </div>
  );
}

export function VikingBotSubmit({
  onSend,
  onStop,
  sending,
  tip,
  className,
  label,
  ...props
}: SubmitProps & { label: string }) {
  const active = useViewActive();
  const button = (
    <Button
      {...props}
      size="small"
      type="primary"
      shape={sending ? 'square' : 'circle'}
      iconOnly
      htmlType="button"
      className={['ov-viking-bot__submit', className].filter(Boolean).join(' ')}
      aria-label={label}
      onClick={(event) =>
        void (sending ? onStop : onSend)?.(
          'nativeEvent' in event ? (event.nativeEvent as Event) : event,
        )
      }
    >
      {sending ? (
        <span className="ov-viking-bot__stop-icon" aria-hidden="true" />
      ) : (
        <SendSvg aria-hidden="true" focusable="false" />
      )}
    </Button>
  );
  // A disabled button dispatches no pointer events, so a tooltip attached to it would
  // never open — exactly when its reason matters most. Wrapping it keeps the native
  // `disabled` semantics (the button is still unreachable and unfocusable) while giving
  // the tooltip a target that does receive hover.
  //
  // 禁用按钮不派发指针事件，挂在它上面的提示永远打不开——而这正是最需要说明原因的时候。
  // 外层包一个 span，保留原生 disabled 语义，同时给提示一个能收到悬停的目标。
  if (
    props.disabled ||
    props['aria-disabled'] === true ||
    props['aria-disabled'] === 'true'
  ) {
    return (
      <Tooltip
        trigger={['hover', 'focus']}
        escToClose
        content={!active ? null : (tip ?? label)}
      >
        <span className="ov-viking-bot__submit-wrap">{button}</span>
      </Tooltip>
    );
  }
  return (
    <Tooltip
      trigger={['hover', 'focus']}
      escToClose
      content={!active ? null : (tip ?? label)}
    >
      {button}
    </Tooltip>
  );
}

export function VikingBotAttach({
  label,
  tip,
  onClick,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; tip?: string }) {
  const active = useViewActive();
  const hasDisabledHint = Boolean(props.disabled && tip !== undefined);
  const hintId = useId();
  const button = (
    <Button
      {...props}
      onClick={
        onClick
          ? (event) =>
              onClick(event as unknown as MouseEvent<HTMLButtonElement>)
          : undefined
      }
      size="mini"
      type="text"
      iconOnly
      htmlType="button"
      className="ov-viking-bot__attach"
      aria-label={label}
      aria-hidden={hasDisabledHint || undefined}
    >
      <AttachSvg aria-hidden="true" focusable="false" />
    </Button>
  );
  // Keep the tooltip anchor mounted while attachment capacity changes.
  return (
    <Tooltip
      trigger={['hover', 'focus']}
      escToClose
      content={!active ? null : (tip ?? label)}
      triggerProps={{ updateOnScroll: true }}
    >
      <span
        className="ov-viking-bot__attach-trigger"
        role={hasDisabledHint ? 'button' : undefined}
        aria-disabled={hasDisabledHint || undefined}
        aria-label={hasDisabledHint ? label : undefined}
        aria-describedby={hasDisabledHint ? hintId : undefined}
      >
        {button}
        {hasDisabledHint ? (
          <span id={hintId} hidden>
            {tip}
          </span>
        ) : null}
      </span>
    </Tooltip>
  );
}
