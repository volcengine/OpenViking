import { useEffect, useRef, useState } from 'react';
import type { ContextPickerEntry } from '../../../components/context-picker/index.js';
import type { VikingBotInteractionFieldContext } from '../../../components/viking-bot/interaction/field-types.js';
import { ChevronRightIcon, FolderIcon } from '../../../icons/index.js';
import { Button } from '../../../shared/primitives/button/button.js';
import { ResourceLink } from '../../../shared/resource-link/resource-link.js';
import { useLocale } from '../../../shared/locale-context.js';
import { nameFromUri } from '../../../shared/directory-tree/rows.js';
import { CompilePicker, type PickerScope } from './picker.js';
import { hitlLabels } from './locales.js';
import { useSuggestedSources } from './directory-validation.js';
import {
  parseCompileUri,
  parseSourceUris,
  withoutSystemSourceUris,
} from './uris.js';

export type CompilePickerScope = PickerScope & {
  onOpenUri?: (_uri: string) => void;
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
}: {
  field: VikingBotInteractionFieldContext<string>;
  scope: CompilePickerScope;
  suggested: readonly string[];
}) {
  const labels = hitlLabels(useLocale());
  const { value: fieldValue, disabled, onChange } = field;
  const value = withoutSystemSourceUris(fieldValue);
  const selected = entries(value, 'source');
  // Restored field state can outlive the request's initial value.
  useEffect(() => {
    if (value !== fieldValue && !disabled) onChange(value);
  }, [value, fieldValue, disabled, onChange]);
  const markEdited = useSuggestedSources(
    field,
    suggested.length ? suggested : ['viking://resources'],
    scope.client,
    scope.requestOptions,
  );
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <div className="ov-viking-bot__compile-source">
      {selected.length ? (
        <div className="ov-viking-bot__compile-source-tags">
          {selected.map(({ uri }) => (
            <span className="ov-viking-bot__compile-source-tag" key={uri}>
              {scope.onOpenUri ? (
                <ResourceLink
                  title={uri}
                  disabled={field.disabled}
                  uri={uri}
                  onOpenUri={scope.onOpenUri}
                >
                  {uri}
                </ResourceLink>
              ) : (
                <span title={uri}>{uri}</span>
              )}
              <Button
                type="text"
                disabled={field.disabled}
                aria-label={labels.removeDirectory(uri)}
                onClick={() => {
                  markEdited();
                  field.onChange(
                    selected
                      .filter((entry) => entry.uri !== uri)
                      .map((entry) => entry.uri)
                      .join('\n'),
                  );
                }}
              >
                ×
              </Button>
            </span>
          ))}
        </div>
      ) : null}
      <Button
        {...field.controlProps}
        ref={trigger}
        type="outline"
        className="ov-viking-bot__directory-trigger ov-viking-bot__compile-source-trigger"
        aria-haspopup="dialog"
        aria-expanded={open && !field.disabled}
        disabled={field.disabled}
        onClick={() => {
          markEdited();
          setOpen(true);
        }}
      >
        <FolderIcon width={14} height={14} />
        <span>{labels.directory}</span>
        <ChevronRightIcon width={12} height={12} />
      </Button>
      {!field.disabled ? (
        <CompilePicker
          mode="source"
          open={open}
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
