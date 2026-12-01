import { useRef, useState } from 'react';
import type { VikingBotInteractionFieldContext } from '../../../components/viking-bot/interaction/field-types.js';
import type { VikingBotInteractionSingleRequest } from '../../../components/viking-bot/interaction/types.js';
import { ChevronRightIcon, FolderIcon } from '../../../icons/index.js';
import { Button } from '../../../shared/primitives/button/button.js';
import { ResourceLink } from '../../../shared/resource-link/resource-link.js';
import { useLocale } from '../../../shared/locale-context.js';
import { CompilePicker } from './picker.js';
import { entries, type CompilePickerScope } from './picker-fields.js';
import { hitlLabels } from './locales.js';
import { parseCompileUri } from './uris.js';

type Choice = Extract<VikingBotInteractionSingleRequest, { kind: 'choice' }>;

export function SkillField({
  field,
  request,
  scope,
}: {
  field: VikingBotInteractionFieldContext<string>;
  request: Choice;
  scope: CompilePickerScope;
}) {
  const labels = hitlLabels(useLocale());
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const uri = parseCompileUri(field.value);
  const fileUri = uri && skillFileUri(uri);
  const choose = (value: string) => {
    field.onChange(value);
    setOpen(false);
  };
  return (
    <div className="ov-viking-bot__compile-skill">
      <div className="ov-viking-bot__compile-skill-label">
        <span>skill</span>
        {fileUri && scope.onOpenUri ? (
          <ResourceLink
            uri={fileUri}
            disabled={field.disabled}
            onOpenUri={scope.onOpenUri}
          >
            {labels.skillDetails} <span aria-hidden="true">↗</span>
          </ResourceLink>
        ) : null}
      </div>
      <Button
        {...field.controlProps}
        ref={trigger}
        type="outline"
        className="ov-viking-bot__directory-trigger"
        aria-label={labels.wikiSkillPickerTitle}
        aria-haspopup="dialog"
        aria-expanded={open && !field.disabled}
        disabled={field.disabled}
        onClick={() => setOpen(true)}
      >
        <FolderIcon width={14} height={14} aria-hidden="true" />
        <span title={fileUri}>{fileUri ?? labels.chooseCustomSkill}</span>
        <ChevronRightIcon width={18} height={18} aria-hidden="true" />
      </Button>
      {open && !field.disabled ? (
        <CompilePicker
          mode="skill"
          initial={fileUri ? entries(fileUri, 'skill') : []}
          scope={scope}
          triggerRef={trigger}
          onOpenUri={scope.onOpenUri}
          onCancel={() => setOpen(false)}
          onConfirm={([entry]) => {
            if (entry) {
              choose(
                request.options.find(
                  ({ value }) => skillFileUri(value) === entry.uri,
                )?.value ?? entry.uri,
              );
            }
          }}
        />
      ) : null}
    </div>
  );
}

function skillFileUri(uri: string) {
  return uri.endsWith('/SKILL.md') ? uri : `${uri.replace(/\/$/, '')}/SKILL.md`;
}
