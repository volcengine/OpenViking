import { getBuiltInLabels } from './built-in-labels.js';
import { Button } from '@arco-design/web-react';
import { IconPlayArrowFill } from '@arco-design/web-react/icon/index.js';
import type { ReactNode } from 'react';

import type { DirectoryTourIntroProps } from './types.js';
import { useI18nRevision } from '../../shared/locale-context.js';
import { mergeLabels } from '../../shared/locale.js';

const teamExperienceCover = new URL(
  './assets/team-experience-cover.png',
  import.meta.url,
).href;

export function TeamExperienceGuideIntro({
  media,
  ...props
}: DirectoryTourIntroProps) {
  const cover = (
    <div className="ov-team-experience-guide__video-cover">
      <img
        className="ov-team-experience-guide__cover"
        src={teamExperienceCover}
        width="968"
        height="500"
        alt=""
      />
      <span className="ov-team-experience-guide__play" aria-hidden="true">
        <IconPlayArrowFill />
      </span>
    </div>
  );
  return <DirectoryTourIntro {...props} media={media ?? cover} />;
}

/** Presentational introduction; media playback and edit actions belong to the host. */
export function DirectoryTourIntro({
  title,
  description,
  features,
  media,
  error,
  actions,
  onDone,
  labels,
}: DirectoryTourIntroProps) {
  useI18nRevision();
  const text = mergeLabels(getBuiltInLabels(), labels);
  return (
    <div className="ov-directory-tour__intro">
      {media && <div className="ov-directory-tour__media">{media}</div>}
      <div className="ov-directory-tour__intro-copy">
        <h3 className="ov-directory-tour__intro-title">{title}</h3>
        <div className="ov-directory-tour__intro-description">
          {description}
        </div>
      </div>
      {features?.length ? (
        <ul className="ov-directory-tour__features">
          {features.map((feature, index) => (
            <li key={index}>{feature}</li>
          ))}
        </ul>
      ) : null}
      {error && (
        <div className="ov-directory-tour__intro-description" role="alert">
          {error}
        </div>
      )}
      <footer className="ov-directory-tour__actions">
        {actions ?? (
          <Button
            size="small"
            type="primary"
            htmlType="button"
            className="ov-directory-tour__primary"
            onClick={onDone}
          >
            {text.done}
          </Button>
        )}
      </footer>
    </div>
  );
}
