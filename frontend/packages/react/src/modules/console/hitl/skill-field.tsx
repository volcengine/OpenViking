import { useRef, useState } from 'react';
import type { VikingBotInteractionControlSlotProps } from '../../../components/viking-bot/interaction/field-types.js';
import type { VikingBotInteractionSingleRequest } from '../../../components/viking-bot/interaction/types.js';
import { useI18nRevision } from '../../../shared/locale-context.js';
import { CompilePicker } from './picker.js';
import { entries, type CompilePickerScope } from './picker-fields.js';
import { hitlLabels } from './locales.js';
import { parseCompileUri } from './uris.js';
import { useSuggestedSkill } from './use-suggested-skill.js';
import { SelectionTrigger } from './selection-trigger.js';
import { SkillDetailsLink, skillPathLabel } from './skill-details.js';

type Choice = Extract<VikingBotInteractionSingleRequest, { kind: 'choice' }>;

export function SkillField({
  field,
  request,
  scope,
  question,
}: {
  field: VikingBotInteractionControlSlotProps<string>;
  request: Choice;
  scope: CompilePickerScope;
  question: string;
}) {
  useI18nRevision();
  const labels = hitlLabels();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { checking, markEdited } = useSuggestedSkill(
    field,
    request.options.length === 1 ? request.options[0]?.value : undefined,
    scope,
  );
  const editableField = { ...field, disabled: field.disabled || checking };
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
        <SkillDetailsLink
          uri={uri ?? ''}
          disabled={editableField.disabled || !uri}
          onOpenUri={scope.onOpenUri}
        />
      </div>
      <SelectionTrigger
        field={editableField}
        triggerRef={trigger}
        uris={fileUri ? [fileUri] : []}
        displayPath={fileUri && skillPathLabel(fileUri)}
        placeholder={labels.chooseCustomSkill}
        open={open && !editableField.disabled}
        onOpen={() => {
          markEdited();
          setOpen(true);
        }}
      />
      {checking ? <span role="status">{labels.checkingSelection}</span> : null}
      {open && !field.disabled ? (
        <CompilePicker
          mode="skill"
          question={question}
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
