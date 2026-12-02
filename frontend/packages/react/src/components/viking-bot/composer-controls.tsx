import { Button } from '../../shared/primitives/button/button.js';
import type { SenderProps } from '@ark-design/ui/sender';
import type { ButtonHTMLAttributes } from 'react';
import SendSvg from '../../../../icons/svg/viking-bot/send.svg?react';
import AttachSvg from '../../../../icons/svg/viking-bot/attach.svg?react';
import { Tooltip } from '../../shared/primitives/tooltip/index.js';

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
  if (!streaming)
    return <VikingBotSubmit {...props} sending={false} label={labels.send} />;
  if (!canSteer)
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
  const button = (
    <Button
      {...props}
      size="small"
      type="primary"
      iconOnly
      htmlType="button"
      className={['ov-viking-bot__submit', className].filter(Boolean).join(' ')}
      aria-label={label}
      onClick={(event) => void (sending ? onStop : onSend)?.(event.nativeEvent)}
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
      <Tooltip content={tip ?? label}>
        <span className="ov-viking-bot__submit-wrap">{button}</span>
      </Tooltip>
    );
  }
  return <Tooltip content={tip ?? label}>{button}</Tooltip>;
}

export function VikingBotAttach({
  label,
  tip,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; tip?: string }) {
  const hasDisabledHint = Boolean(props.disabled && tip !== undefined);
  const button = (
    <Button
      {...props}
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
    <Tooltip content={tip ?? label}>
      <span
        className="ov-viking-bot__attach-trigger"
        role={hasDisabledHint ? 'button' : undefined}
        aria-disabled={hasDisabledHint || undefined}
        aria-label={hasDisabledHint ? label : undefined}
        tabIndex={hasDisabledHint ? 0 : undefined}
      >
        {button}
      </span>
    </Tooltip>
  );
}
