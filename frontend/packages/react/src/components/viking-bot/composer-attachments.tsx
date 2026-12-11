import { Button, Tooltip } from '@arco-design/web-react';
import { useRef } from 'react';

import { VikingBotIcon } from '../../icons/viking-bot-icons.js';
import { renderFileTypeIcon } from '../../shared/file-type-icon.js';
import { useViewActive } from '../../shared/view-activity.js';
import type { VikingBotAttachment, VikingBotLabels } from './model.js';
import { VikingBotAttach } from './composer-controls.js';

export function attachmentsAreReady(items: readonly VikingBotAttachment[]) {
  return items.every(({ status = 'ready' }) => status === 'ready');
}

export function ComposerFileButton({
  accept,
  disabled,
  label,
  tip,
  onFiles,
}: {
  accept?: string;
  disabled?: boolean;
  label: string;
  tip?: string;
  onFiles: (files: readonly File[]) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        accept={accept}
        multiple
        hidden
        onChange={(event) => {
          onFiles([...(event.target.files ?? [])]);
          event.target.value = '';
        }}
      />
      <VikingBotAttach
        label={label}
        tip={tip}
        disabled={disabled}
        onClick={() => input.current?.click()}
      />
    </>
  );
}

export function ComposerAttachments({
  items,
  onRemove,
  disabled,
  labels,
}: {
  items: readonly VikingBotAttachment[];
  onRemove?: (item: VikingBotAttachment) => void;
  disabled?: boolean;
  labels: Required<VikingBotLabels>;
}) {
  const active = useViewActive();
  if (!items.length) return null;
  return (
    <ul className="ov-viking-bot__attachments">
      {items.map((item) => {
        const failed = item.status === 'error';
        // A failed attachment turns the whole tag into a warning and keeps the full reason
        // in a tooltip: the server message is far longer than the tag and would otherwise
        // be squeezed into the row.
        //
        // 失败的附件把整条标签变成警告态，完整原因放进 tooltip：服务端消息远长于标签，
        // 内联展示只会把它挤在行内。
        const reason = failed
          ? (item.errorMessage ?? labels.attachmentUploadFailed)
          : undefined;
        const row = (
          <li
            className={
              failed
                ? 'ov-viking-bot__attachment-row ov-viking-bot__attachment-row--error'
                : 'ov-viking-bot__attachment-row'
            }
          >
            {renderFileTypeIcon(item.name, {
              size: 14,
              className: 'ov-viking-bot__attachment-icon',
            })}
            <span className="ov-viking-bot__attachment-name">{item.name}</span>
            {failed ? (
              <span className="ov-viking-bot__attachment-status" role="alert">
                {labels.attachmentUploadFailed}
              </span>
            ) : item.status === 'pending' || item.status === 'uploading' ? (
              <span role="status">{labels.uploadingAttachment}</span>
            ) : null}
            {onRemove ? (
              <Button
                size="mini"
                type="text"
                iconOnly
                className="ov-viking-bot__attachment-remove"
                htmlType="button"
                aria-label={`${labels.removeAttachment}: ${item.name}`}
                disabled={disabled}
                onClick={() => onRemove(item)}
              >
                <VikingBotIcon name="remove" width={12} height={12} />
              </Button>
            ) : null}
          </li>
        );
        return (
          <Tooltip
            trigger={reason ? ['hover', 'focus'] : 'hover'}
            escToClose
            key={item.key}
            content={!active ? null : reason}
          >
            {row}
          </Tooltip>
        );
      })}
    </ul>
  );
}

/** Explain which upload condition is blocking the composer. */
export function attachmentSendTip(
  attachments: NonNullable<
    import('./types.js').VikingBotComposerProps['attachments']
  >,
  labels: Pick<
    ReturnType<typeof import('./labels.js').resolveVikingBotLabels>,
    'sendBlockedByAttachment' | 'sendBlockedByUpload'
  >,
) {
  const blockedAttachment = attachments.find(
    ({ status = 'ready' }) => status === 'error',
  );
  const uploadingAttachment = attachments.find(
    ({ status = 'ready' }) => status === 'pending' || status === 'uploading',
  );
  return blockedAttachment
    ? labels.sendBlockedByAttachment
    : uploadingAttachment
      ? labels.sendBlockedByUpload
      : undefined;
}
