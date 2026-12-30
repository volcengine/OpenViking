import { MiddleEllipsisPath } from '../../components/middle-ellipsis-path/index.js';
import { Tooltip } from '@arco-design/web-react';
import { useState } from 'react';
import type { RefObject } from 'react';
import Markdown from 'react-markdown';
import { ArrowUpRightIcon, FileLinkIcon } from '../../icons/index.js';

import { ExperienceSourceMessages } from './experience-source-messages.js';
import { ScopedModal } from '../../shared/feedback/scoped-modal.js';

import { useLocale } from '../../shared/locale-context.js';
import { experienceLabels, trajectoryDetailLabels } from './labels.js';
import { ExperienceQueryState } from './experience-state.js';
import { ExperienceCopyAction } from './experience-copy-action.js';
import type {
  ExperienceDashboardState,
  ExperienceTrajectory,
  ExperienceTrajectoryMessages,
} from './types.js';

export function ExperienceTrajectoryDetail({
  trajectory,
  triggerRef,
  content,
  messages,
  contentState,
  messagesState,
  onClose,
  onOpenUri,
}: {
  trajectory: ExperienceTrajectory;
  triggerRef: RefObject<HTMLButtonElement | null>;
  content?: string;
  messages?: ExperienceTrajectoryMessages;
  contentState: ExperienceDashboardState;
  messagesState: ExperienceDashboardState;
  onClose: () => void;
  onOpenUri?: (uri: string) => void;
}) {
  const locale = useLocale();
  const copy = trajectoryDetailLabels();
  const t = experienceLabels();
  const [raw, setRaw] = useState(false);
  const query = { loading: t.loading, failed: t.failed, retry: t.retry };
  return (
    <ScopedModal
      open
      title={t.trajectoryDetails}
      className="ov-experience-trajectory-detail"
      triggerRef={triggerRef}

      onClose={onClose}
    >
      <header className="ov-experience-trajectory-detail__header">
        <FileLinkIcon aria-hidden="true" width={12} height={12} />
        <h2>
          <MiddleEllipsisPath text={trajectory.uri} focusable />
        </h2>
        <ExperienceCopyAction value={trajectory.uri} labels={t} />
        {onOpenUri ? (
          <Tooltip
            trigger={['hover', 'focus']}
            escToClose
            content={t.open}
            position="top"
          >
            <button
              type="button"
              className="ov-experience-dashboard__icon-button"
              aria-label={t.open}
              onClick={() => {
                onClose();
                onOpenUri(trajectory.uri);
              }}
            >
              <ArrowUpRightIcon width={12} height={12} />
            </button>
          </Tooltip>
        ) : null}
      </header>
      <div className="ov-experience-trajectory-detail__columns">
        <section
          className="ov-experience-trajectory-detail__document"
          aria-label={copy.body}
        >
          <div className="ov-experience-trajectory-detail__frame">
            <div className="ov-experience-trajectory-detail__toolbar">
              <div className="ov-experience-trajectory-detail__modes">
                <button
                  type="button"
                  aria-pressed={!raw}
                  onClick={() => setRaw(false)}
                >
                  {copy.preview}
                </button>
                <button
                  type="button"
                  aria-pressed={raw}
                  onClick={() => setRaw(true)}
                >
                  Markdown
                </button>
              </div>
              <ExperienceCopyAction value={content} labels={t} labelled />
            </div>
            <div className="ov-experience-trajectory-detail__document-body">
              {content ? (
                raw ? (
                  <pre>{content}</pre>
                ) : (
                  <Markdown skipHtml disallowedElements={['img']}>
                    {content}
                  </Markdown>
                )
              ) : (
                <ExperienceQueryState
                  {...query}
                  state={contentState}
                  rows={4}
                  empty={copy.emptyBody}
                />
              )}
            </div>
          </div>
        </section>
        <section
          className="ov-experience-trajectory-detail__message-panel"
          aria-label={copy.messages}
        >
          <header className="ov-experience-trajectory-detail__message-heading">
            <h3>{copy.messages}</h3>
            {messages?.archiveUri ? (
              <p>
                <MiddleEllipsisPath text={messages.archiveUri} focusable />
              </p>
            ) : null}
          </header>
          <div className="ov-experience-trajectory-detail__message-viewport">
            {messages?.items.length ? (
              <ExperienceSourceMessages
                items={messages.items}
                locale={locale}
                unknown={t.unknown}
              />
            ) : (
              <ExperienceQueryState
                {...query}
                state={messagesState}
                rows={6}
                empty={copy.emptyMessages}
              />
            )}
          </div>
        </section>
      </div>
    </ScopedModal>
  );
}
