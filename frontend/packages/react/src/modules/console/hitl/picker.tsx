import { compilePickerSlots } from './compile-picker-slots.js';
import { CompileSkillDialog } from './compile-skill-dialog.js';
import { pickerOperations, pickerRows } from './picker-operations.js';
import { useState } from 'react';
import { useOvClient } from '../../../client/provider.js';

import type { CompilePickerProps } from './picker-types.js';
export type { PickerScope } from './picker-types.js';
import {
  ContextPicker,
  type ContextPickerEntry,
} from '../../../components/context-picker/index.js';
import { ContextPickerPanel } from '../../../components/context-picker/context-picker.js';
import { getFileTypeIcon } from '../../../icons/index.js';
import { useLocale } from '../../../shared/locale-context.js';
import { isSystemUri } from '../../../shared/resource-uri.js';
import { useConversationReferences } from '../use-conversation-references.js';
import { hitlLabels } from './locales.js';

import { useWritableTargetParent } from './target-directory-creation.js';
import { TargetPickerCreate } from './target-picker-create.js';
import { resolveInteractionLabels } from '../../../components/viking-bot/interaction/labels.js';

/** Example skills ship with the console; a custom skill usually starts from a copy of one. */
const COMPILE_EXAMPLE_SKILLS = 'viking://system/compile/example-skills';

export function CompilePicker({
  mode,
  open = true,
  initial,
  scope,
  triggerRef,
  onConfirm,
  onCancel,
  onOpenUri,
  slots,
  question,
}: CompilePickerProps) {
  const locale = useLocale();
  const labels = hitlLabels();
  const uploadClient = useOvClient();
  const [browsedRoot, setBrowsedRoot] = useState<string>();
  const [creating, setCreating] = useState<string>();
  const [uploading, setUploading] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [draft, setDraft] = useState<readonly ContextPickerEntry[]>();
  const skill = mode === 'skill';
  const filterSelection = (items: readonly ContextPickerEntry[]) =>
    skill ? items : items.filter((entry) => !isSystemUri(entry.uri));
  const value = filterSelection(draft ?? initial);
  const parentUri = value[0]?.uri ?? browsedRoot ?? 'viking://resources';
  const canCreate = useWritableTargetParent(
    scope.client,
    mode === 'target' ? parentUri : undefined,
    scope.requestOptions,
  );
  const [query, setQuery] = useState('');
  const referenceState = useConversationReferences({
    ...scope,
    directoryClient: scope.client,
    enabled: true,
    preloadDirectory: true,
    searchSkills: mode === 'skill',
  });
  const { references } = referenceState;
  const operations = pickerOperations(
    referenceState,
    mode === 'target' ? setBrowsedRoot : undefined,
  );
  if (!open) return null;
  const clearQuery = () => {
    setQuery('');
    references?.onQueryChange?.('');
  };
  const reset = () => {
    setBrowsedRoot(undefined);
    setDraft(undefined);
    clearQuery();
  };
  const source = mode === 'source';
  const rows = pickerRows(references, mode).filter(
    (row) =>
      skill ||
      !isSystemUri(row.kind === 'entry' ? row.uri : (row.parentId ?? '')),
  );
  const directoryLabels = resolveInteractionLabels();
  if (creating && scope.client) {
    return (
      <TargetPickerCreate
        parentUri={creating}
        locale={locale}
        triggerRef={triggerRef}
        client={scope.client}
        options={scope.requestOptions}
        onClose={() => setCreating(undefined)}
        onCreated={(uri) => {
          clearQuery();
          setDraft([
            { uri, name: uri.split('/').pop() ?? uri, type: 'directory' },
          ]);
          setCreating(undefined);
        }}
      />
    );
  }
  const Picker = skill ? ContextPickerPanel : ContextPicker;
  const picker = (
    <Picker
      open
      locale={locale}
      rootOrder="context"
      className={
        source
          ? 'ov-viking-bot__source-picker'
          : skill
            ? 'ov-viking-bot__skill-picker'
            : 'ov-viking-bot__target-picker'
      }
      renderRowIcon={
        skill
          ? (row) => {
              const Icon = getFileTypeIcon(row.name);
              return <Icon width={14} height={14} aria-hidden="true" />;
            }
          : undefined
      }
      renderRowTooltip={() => null}
      title={
        question ??
        (mode === 'target'
          ? labels.titles.compile_target
          : source
            ? labels.titles.compile_source
            : labels.wikiSkillPickerTitle)
      }
      triggerRef={triggerRef}
      rows={rows}
      value={value}
      multiple={source}
      showSelection={!source && value.length > 0}
      revealUri={skill && !value.length ? COMPILE_EXAMPLE_SKILLS : undefined}
      labels={
        skill
          ? { search: labels.searchSkills, selected: labels.selectedSkill }
          : mode === 'target'
            ? {
                search: directoryLabels.directorySearch,
                selected: directoryLabels.directorySelected,
              }
            : undefined
      }
      loading={references?.isLoading}
      error={references?.error}
      query={query}
      onQueryChange={(text) => {
        setQuery(text);
        references?.onQueryChange?.(text);
      }}
      operations={operations}
      onChange={(items) => setDraft(filterSelection(items))}
      onCancel={() => {
        reset();
        onCancel();
      }}
      onConfirm={(items) => {
        reset();
        onConfirm(filterSelection(items));
      }}
      onOpenEntry={
        !skill && onOpenUri ? (entry) => onOpenUri(entry.uri) : undefined
      }
      slots={compilePickerSlots({
        mode,
        slots,
        editSkill: uploadClient ? () => setUploading(true) : undefined,
        addSkillLabel: labels.addSkill,
        createLabel: directoryLabels.directoryCreate,
        canCreate,
        create: () => setCreating(parentUri),
        disableConfirm:
          source && filterSelection(initial).length > 0 && !value.length,
        loading: references?.isLoading,
      })}
    />
  );
  if (!skill) return picker;
  return (
    <CompileSkillDialog
      picker={picker}
      question={question}
      triggerRef={triggerRef}
      onCancel={onCancel}
      uploading={uploading}
      client={uploadClient ?? undefined}
      requestOptions={scope.requestOptions}
      uploadBusy={uploadBusy}
      setUploadBusy={setUploadBusy}
      setUploading={setUploading}
      onUpload={(entry) => {
        clearQuery();
        setDraft([entry]);
      }}
    />
  );
}
