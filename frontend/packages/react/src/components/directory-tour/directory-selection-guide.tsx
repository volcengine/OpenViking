import { Button } from '@arco-design/web-react';
import { i18next } from '../../i18n/instance.js';
import type { ReactNode } from 'react';
import { useI18nRevision } from '../../shared/locale-context.js';
import { mergeLabels, type Locale } from '../../shared/locale.js';

import { DirectoryTour } from './directory-tour.js';
import type { DirectoryTourProps } from './types.js';
import illustration from './assets/directory-selection.png';
import CloseIcon from '../../../../icons/svg/viking-bot/context-close.svg?react';

export type DirectorySelectionOutput = 'wiki' | 'daily-report';

export interface DirectorySelectionGuideLabels {
  title: string;
  description: string;
  confirm: string;
  close: string;
  retry: string;
}

function selectionLabels(
  output: DirectorySelectionOutput,
  labels?: Partial<DirectorySelectionGuideLabels>,
): DirectorySelectionGuideLabels {
  return mergeLabels(
    {
      title: i18next.t('directory_selection_title', '快速选择目录至对话中'),
      description:
        output === 'wiki'
          ? i18next.t(
              'directory_selection_description_wiki',
              '在目录树中选择需要生成 Wiki 的源目录，即可快速添加到 Bot。',
            )
          : i18next.t(
              'directory_selection_description_report',
              '在目录树中选择需要生成日报 / 周报的源目录，即可快速添加到 Bot。',
            ),
      confirm: i18next.t('directory_selection_confirm', '知道了'),
      close: i18next.t('directory_selection_close', '关闭目录选择引导'),
      retry: i18next.t('directory_selection_retry', '重试'),
    },
    labels,
  );
}

export interface DirectorySelectionGuideContentProps {
  locale?: Locale;
  output?: DirectorySelectionOutput;
  labels?: Partial<DirectorySelectionGuideLabels>;
  media?: ReactNode;
  busy?: boolean;
  error?: string;
  onConfirm?: () => void;
  onClose?: () => void;
  onRetry?: () => void;
}

/** The Console and Workbench share the same artwork, copy layout and actions. */
export function DirectorySelectionGuideContent({
  output = 'wiki',
  labels,
  media,
  busy,
  error,
  onConfirm,
  onClose,
  onRetry,
}: DirectorySelectionGuideContentProps) {
  useI18nRevision();
  const text = selectionLabels(output, labels);
  return (
    <section
      className="ov-directory-selection-guide__content"
      aria-label={text.title}
    >
      {onClose && (
        <Button
          type="text"
          size="mini"
          iconOnly
          className="ov-directory-selection-guide__close"
          aria-label={text.close}
          onClick={onClose}
        >
          <CloseIcon width={14} height={14} aria-hidden="true" />
        </Button>
      )}
      {media ?? (
        <img
          className="ov-directory-selection-guide__illustration"
          src={illustration}
          alt=""
          aria-hidden="true"
        />
      )}
      <div className="ov-directory-selection-guide__copy">
        <h3 className="ov-directory-selection-guide__title">{text.title}</h3>
        <p className="ov-directory-selection-guide__description">
          {text.description}
        </p>
      </div>
      {error && (
        <p className="ov-directory-selection-guide__description" role="alert">
          {error}
        </p>
      )}
      <div className="ov-directory-selection-guide__footer">
        <Button
          type="primary"
          size="mini"
          loading={busy}
          onClick={error ? onRetry : onConfirm}
        >
          {error ? text.retry : text.confirm}
        </Button>
      </div>
    </section>
  );
}

export interface DirectorySelectionGuideProps extends Pick<
  DirectoryTourProps,
  'open' | 'locale' | 'locateTarget' | 'onClose' | 'className' | 'style'
> {
  output?: DirectorySelectionOutput;
  labels?: Partial<DirectorySelectionGuideLabels>;
  onComplete?: () => void;
}

/** A single non-modal step; hosts own completion history and guide priority. */
export function DirectorySelectionGuide({
  output = 'wiki',
  labels,
  locale: localeProp,
  className,
  onComplete,
  ...props
}: DirectorySelectionGuideProps) {
  useI18nRevision();
  const text = selectionLabels(output, labels);
  return (
    <DirectoryTour
      {...props}
      locale={localeProp}
      alignToTargetTop
      className={['ov-directory-selection-guide', className]
        .filter(Boolean)
        .join(' ')}
      locateTimeout={5000}
      steps={[
        {
          id: 'directory-selection',
          target: 'directory-selection',
          title: text.title,
          description: text.description,
          cardWidth: 252,
          illustration: null,
          nextLabel: text.confirm,
        },
      ]}
      onComplete={onComplete}
      renderContent={({ complete, close }) => (
        <DirectorySelectionGuideContent
          output={output}
          labels={labels}
          onConfirm={complete}
          onClose={props.onClose ? close : undefined}
        />
      )}
    />
  );
}
