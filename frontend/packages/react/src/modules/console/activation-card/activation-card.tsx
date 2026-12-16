import { getBuiltInLabels } from './built-in-labels.js';
import { Button } from '@arco-design/web-react';
import { useId, type MouseEventHandler, type ReactNode } from 'react';
import {
  ArrowRightIcon,
  DocumentIcon,
  WikiBookIcon,
} from '../../../icons/index.js';
import { useI18nRevision } from '../../../shared/locale-context.js';
import { type Locale } from '../../../shared/locale.js';

import { IconLoading } from '@arco-design/web-react/icon/index.js';

import type { BotActivationState } from '../use-bot-activation.js';
import { useActivationAnnouncement } from './use-activation-announcement.js';

export interface ConsoleActivationCardProps {
  status: 'checking' | 'cancelled' | 'inactive' | 'activating' | 'error';
  locale?: Locale;
  onAction?: MouseEventHandler<HTMLButtonElement>;
  actionDisabled?: boolean;
  actions?: ReactNode;
  media?: ReactNode;
  intro?: ReactNode;
  title?: string;
  description?: string;
}

export function ConsoleActivationStatus({
  status,
  active,
  identity,
}: {
  status: BotActivationState['status'];
  active: boolean;
  identity: object;
  locale?: Locale;
}) {
  useI18nRevision();
  const labels = getBuiltInLabels();
  const messages: Partial<Record<BotActivationState['status'], string>> = {
    checking: labels.checking,
    starting: labels.activating,
    cancelled: labels.cancelled,
    ready: labels.ready,
    'not-started': labels.inactive,
  };
  const message = messages[status] ?? '';
  const announce = useActivationAnnouncement(active, message, identity);
  return (
    <span
      ref={announce}
      className="ov-console-activation__announcement"
      role="status"
      aria-atomic="true"
    />
  );
}

function ActivationArtwork() {
  return (
    <div className="ov-console-activation__artwork" aria-hidden="true">
      <div className="ov-console-activation__window">
        <div className="ov-console-activation__window-bar">
          <span className="ov-console-activation__window-dots" />
          <span className="ov-console-activation__window-address" />
        </div>
        <div className="ov-console-activation__window-body">
          <div className="ov-console-activation__window-nav">
            <span />
            <span />
            <span />
            <span />
          </div>
          <div className="ov-console-activation__window-source">
            <DocumentIcon width={24} height={24} />
            <span />
            <span />
          </div>
          <div className="ov-console-activation__window-wiki">
            <WikiBookIcon width={18} height={18} />
            <span />
            <span />
            <span />
          </div>
        </div>
      </div>
    </div>
  );
}

export function ConsoleActivationCard({
  status,
  onAction,
  actionDisabled,
  actions,
  media,
  intro,
  title,
  description,
}: ConsoleActivationCardProps) {
  useI18nRevision();
  const labels = getBuiltInLabels();
  const titleId = useId();
  const defaultIntro = intro === undefined;
  const heading = title ?? labels.title;
  const detail = description ?? labels.description;

  if (status === 'checking' || status === 'cancelled')
    return (
      <div className="ov-console-activation" aria-busy={status === 'checking'}>
        <p className="ov-console-activation__checking">
          {status === 'checking' ? <IconLoading /> : null}
          {status === 'checking' ? labels.checking : labels.cancelled}
        </p>
      </div>
    );

  const activating = status === 'activating';
  const failed = status === 'error';
  return (
    <section
      className="ov-console-activation"
      aria-labelledby={defaultIntro && heading ? titleId : undefined}
    >
      <div
        className={[
          'ov-console-activation__main',
          !defaultIntro &&
            intro !== null &&
            'ov-console-activation__main--custom-intro',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {defaultIntro ? (
          <>
            <div className="ov-console-activation__cover">
              {media ?? <ActivationArtwork />}
            </div>
            {heading || detail ? (
              <div className="ov-console-activation__copy">
                {heading ? (
                  <h2 className="ov-console-activation__title" id={titleId}>
                    {heading}
                  </h2>
                ) : null}
                {detail ? (
                  <p className="ov-console-activation__description">{detail}</p>
                ) : null}
              </div>
            ) : null}
          </>
        ) : intro !== null ? (
          <div className="ov-console-activation__intro">{intro}</div>
        ) : null}
        <div className="ov-console-activation__actions">
          <Button
            type="primary"
            className="ov-console-activation__action ov-inline-button"
            disabled={actionDisabled || (!onAction && !activating)}
            loading={activating}
            onClick={
              onAction
                ? (event) =>
                    onAction(
                      event as unknown as React.MouseEvent<HTMLButtonElement>,
                    )
                : undefined
            }
          >
            {activating
              ? labels.activating
              : failed
                ? labels.retry
                : labels.enable}
            {status === 'inactive' ? (
              <ArrowRightIcon aria-hidden="true" />
            ) : null}
          </Button>
          {actions}
        </div>
      </div>
    </section>
  );
}
