import { ArrowUpRightIcon } from '../../../icons/index.js';
import { ResourceLink } from '../../../shared/resource-link/resource-link.js';
import { useLocale } from '../../../shared/locale-context.js';
import { hitlLabels } from './locales.js';

/** A skill URI may name the skill directory; its document is always SKILL.md. */
export function skillDocumentUri(uri: string) {
  return /\/SKILL\.md$/.test(uri) ? uri : `${uri.replace(/\/$/, '')}/SKILL.md`;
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
  return (
    <ResourceLink
      className="ov-viking-bot__interaction-option-action"
      uri={document}
      title={document}
      disabled={disabled || !onOpenUri}
      onOpenUri={onOpenUri}
    >
      {hitlLabels(useLocale()).skillDetails}
      <ArrowUpRightIcon width={12} height={12} />
    </ResourceLink>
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
