import { Tooltip } from '@arco-design/web-react';
import { useEffect, useId, useRef, useState } from 'react';
import ExternalLinkIcon from '../../../../../icons/svg/viking-bot/interaction-external-link.svg?react';
import { ResourceLink } from '../../../shared/resource-link/resource-link.js';
import { useI18nRevision } from '../../../shared/locale-context.js';
import { hitlLabels } from './locales.js';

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
  const tipId = useId();
  const [open, setOpen] = useState(false);
  const [ready, setReady] = useState(false);
  const linkRef = useRef<HTMLAnchorElement>(null);
  useI18nRevision();
  const label = hitlLabels().skillDetails;
  if (unavailable && open) setOpen(false);
  const visible = !unavailable && open;
  useEffect(() => {
    setReady(visible);
  }, [visible]);
  return (
    <Tooltip
      content={
        visible ? (
          <span key="tip" id={tipId} data-ready={ready || undefined}>
            {document}
          </span>
        ) : (
          <span key="empty" />
        )
      }
      disabled={unavailable}
      popupVisible={visible}
      onVisibleChange={(next) => {
        if (!unavailable) setOpen(next);
      }}
      trigger={['hover', 'focus']}
      triggerProps={{
        mouseEnterDelay: 120,
        clickToClose: false,
        getTargetDOMNode: () => linkRef.current!,
      }}
      escToClose
    >
      <ResourceLink
        ref={linkRef}
        className="ov-viking-bot__interaction-option-action"
        uri={document}
        disabled={unavailable}
        aria-describedby={visible ? tipId : undefined}
        onFocus={() => {
          if (!unavailable) setOpen(true);
        }}
        onBlur={() => setOpen(false)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && visible) {
            event.stopPropagation();
            setOpen(false);
          }
        }}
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
