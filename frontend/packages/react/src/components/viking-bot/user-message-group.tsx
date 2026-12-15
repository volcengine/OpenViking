import { Fragment, type ReactNode } from 'react';
import { Bubble } from '@openviking/agentic-ui/bubble';
import { UserMessageFileList } from '@openviking/agentic-ui/user-message-file-list';

import { VikingBotIcon } from '../../icons/viking-bot-icons.js';
import { renderFileTypeIcon } from '../../shared/file-type-icon.js';
import { ResourceLink } from '../../shared/resource-link/resource-link.js';
import { MiddleEllipsisPath } from '../middle-ellipsis-path/index.js';
import { MessageBody } from './ark-message-body.js';
import type { VikingBotMessage } from './model.js';
import { renderPart } from './render-part.js';
import type { VikingBotMessageListProps } from './types.js';

export function UserMessageGroup({
  message,
  labels,
  footer,
  onOpenUri,
}: {
  message: VikingBotMessage;
  labels: NonNullable<VikingBotMessageListProps['labels']>;
  footer: ReactNode;
  onOpenUri?: (uri: string) => void;
}) {
  const attachments = message.parts.filter(
    (part) => part.type === 'attachment',
  );
  const parts = message.parts.filter((part) => part.type !== 'attachment');
  const hasContent = parts.some(
    (part) => part.type !== 'text' || Boolean(part.displayText ?? part.text),
  );
  const references = message.references ?? [];
  if (!hasContent && attachments.length === 0 && references.length === 0)
    return null;

  return (
    <div
      className={`ov-viking-bot__user-message-group${message.answerSummary ? ' ov-viking-bot__user-message-group--answers' : ''}`}
    >
      {references.map((reference, index) => (
        <div
          className="ov-viking-bot__user-message-attachments"
          data-reference-row
          key={`${reference.uri}:${index}`}
        >
          <ResourceLink
            className="ov-viking-bot__reference-tag"
            aria-label={labels.openReference?.replace('{uri}', reference.uri)}
            uri={reference.uri}
            onOpenUri={onOpenUri}
          >
            {reference.type === 'directory' ? (
              <VikingBotIcon name="contextFolder" width={14} height={14} />
            ) : (
              renderFileTypeIcon(reference.name, { size: 14 })
            )}
            <MiddleEllipsisPath
              value={reference.uri}
              className="ov-viking-bot__reference-path"
            />
          </ResourceLink>
        </div>
      ))}
      {attachments.length > 0 ? (
        <UserMessageFileList
          className="ov-viking-bot__user-message-attachments"
          items={attachments.map((part, index) => ({
            id: part.uri ?? String(index),
            title: part.name,
            previewEnabled: false,
          }))}
          renderItem={(_item, index) => (
            <Fragment key={index}>
              {renderPart(attachments[index], { labels, onOpenUri })}
            </Fragment>
          )}
        />
      ) : null}
      {hasContent ? (
        <Bubble
          className="ov-viking-bot__user-bubble"
          placement="end"
          variant="filled"
          maxHeight="9999px"
        >
          <div className="ov-viking-bot__user-message-content">
            {message.answerSummary ? (
              <dl className="ov-viking-bot__answer-summary">
                {message.answerSummary.map((row, index) => (
                  <Fragment key={index}>
                    <dt>{row.label}</dt>
                    <dd>{row.value}</dd>
                  </Fragment>
                ))}
              </dl>
            ) : (
              <MessageBody
                message={{ ...message, parts }}
                labels={labels}
                onOpenUri={onOpenUri}
              />
            )}
          </div>
        </Bubble>
      ) : null}
      {footer}
    </div>
  );
}
