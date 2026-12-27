import { useEffect, useRef, useState } from 'react';
import type { ContextPickerEntry } from '../../../components/context-picker/index.js';
import type { VikingBotInteractionControlSlotProps } from '../../../components/viking-bot/interaction/field-types.js';
import { useI18nRevision } from '../../../shared/locale-context.js';
import { nameFromUri } from '../../../shared/directory-tree/rows.js';
import { CompilePicker, type PickerScope } from './picker.js';
import { hitlLabels } from './locales.js';
import { useSuggestedSources } from './directory-validation.js';
import {
  parseCompileUri,
  parseSourceUris,
  withoutSystemSourceUris,
} from './uris.js';
import { SelectionTrigger } from './selection-trigger.js';
import type { ConsoleHitlOptions } from './types.js';

export type CompilePickerScope = PickerScope & {
  onOpenUri?: (_uri: string) => void;
  renderSourceTag?: NonNullable<ConsoleHitlOptions['slots']>['sourceTag'];
};

export function entries(
  value: string,
  mode: 'source' | 'skill',
): ContextPickerEntry[] {
  const skill = mode === 'skill' ? parseCompileUri(value) : undefined;
  const uris =
    mode === 'source'
      ? (parseSourceUris(withoutSystemSourceUris(value)) ?? [])
      : skill
        ? [skill]
        : [];
  return uris.map((uri) => ({
    name: nameFromUri(uri),
    uri,
    type: mode === 'skill' && uri.endsWith('/SKILL.md') ? 'file' : 'directory',
  }));
}

export function SourceField({
  field,
  scope,
  suggested,
  question,
}: {
  field: VikingBotInteractionControlSlotProps<string>;
  scope: CompilePickerScope;
  suggested: readonly string[];
  question: string;
}) {
  useI18nRevision();
  const labels = hitlLabels();
  const value = withoutSystemSourceUris(field.value);
  const selected = entries(value, 'source');
  // Restored field state can outlive the request's initial value.
  const {
    value: fieldValue,
    disabled: fieldDisabled,
    onChange: changeField,
  } = field;
  useEffect(() => {
    if (value !== fieldValue && !fieldDisabled) changeField(value);
  }, [value, fieldValue, fieldDisabled, changeField]);
  const markEdited = useSuggestedSources(
    field,
    suggested,
    scope.client,
    scope.requestOptions,
  );
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <div className="ov-viking-bot__compile-source">
      <SelectionTrigger
        field={field}
        triggerRef={trigger}
        uris={selected.map((entry) => entry.uri)}
        placeholder={labels.sourceDirectoryPlaceholder}
        source
        onOpenUri={scope.onOpenUri}
        renderSourceTag={scope.renderSourceTag}
        onRemove={(uri) => {
          markEdited();
          field.onChange(
            selected
              .filter((entry) => entry.uri !== uri)
              .map((entry) => entry.uri)
              .join('\n'),
          );
        }}
        onClear={() => {
          markEdited();
          field.onChange('');
        }}
        open={open && !field.disabled}
        onOpen={() => {
          markEdited();
          setOpen(true);
        }}
      />
      {!field.disabled ? (
        <CompilePicker
          mode="source"
          open={open}
          question={question}
          initial={selected}
          scope={scope}
          triggerRef={trigger}
          onOpenUri={scope.onOpenUri}
          onCancel={() => setOpen(false)}
          onConfirm={(items) => {
            field.onChange(items.map((entry) => entry.uri).join('\n'));
            setOpen(false);
          }}
        />
      ) : null}
    </div>
  );
}
