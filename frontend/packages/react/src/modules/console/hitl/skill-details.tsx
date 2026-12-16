import ExternalLinkIcon from '../../../../../icons/svg/viking-bot/interaction-external-link.svg?react';
import { ResourceLink } from '../../../shared/resource-link/resource-link.js';
import { useI18nRevision } from '../../../shared/locale-context.js';
import { hitlLabels } from './locales.js';
import { Tooltip } from '../../../shared/primitives/tooltip/index.js';

/** A skill URI may name the skill directory; its document is always SKILL.md. */
export function skillDocumentUri(uri: string) {
  return /\/SKILL\.md$/.test(uri) ? uri : `${uri.replace(/\/$/, '')}/SKILL.md`;
}

export function skillPathLabel(document: string) {
  const parts = document.slice('viking://'.length).split('/');
  return parts.length > 2 ? `viking://${parts[0]}/.../SKILL.md` : document;
}

/** Opens the skill's SKILL.md in the host's file browser. */
export function SkillDetailsLink({
  uri,
  disabled,
  onOpenUri,
}: {
  uri: string;
  disabled: boolean;
  onOpenUri?: (_uri: string) => void;
}) {
  const document = skillDocumentUri(uri);
  const unavailable = disabled || !onOpenUri;
  useI18nRevision();
  const label = hitlLabels().skillDetails;
  return (
    <Tooltip content={document} disabled={unavailable} delay={120}>
      <ResourceLink
        className="ov-viking-bot__interaction-option-action"
        uri={document}
        disabled={unavailable}
        onOpenUri={onOpenUri}
      >
        <span>{label}</span>
        <ExternalLinkIcon width={12} height={12} aria-hidden />
      </ResourceLink>
    </Tooltip>
  );
}

/** Each recommended skill gets a details link that opens its SKILL.md. */
export function withSkillDetails<T extends { value: string }>(
  options: readonly T[],
  disabled: boolean,
  onOpenUri?: (_uri: string) => void,
) {
  return options.map((option) => ({
    ...option,
    action: (
      <SkillDetailsLink
        uri={option.value}
        disabled={disabled}
        onOpenUri={onOpenUri}
      />
    ),
  }));
}
