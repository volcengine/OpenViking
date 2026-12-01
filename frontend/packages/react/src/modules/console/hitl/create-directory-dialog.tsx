import { useId, useRef, useState } from 'react';
import { Button } from '../../../shared/primitives/button/button.js';
import { Input } from '../../../shared/primitives/input/input.js';
import { Modal } from '../../../shared/primitives/modal/modal.js';
import { useLocale } from '../../../shared/locale-context.js';
import { hitlLabels } from './locales.js';
import type { CompilePickerScope } from './picker-fields.js';
import {
  childDirectoryUri,
  createCompileDirectory,
} from './target-directory.js';

/** Creates one directory inside the parent the picker is currently showing. */
export function CreateDirectoryDialog({
  parentUri,
  scope,
  onCancel,
  onCreated,
}: {
  parentUri: string;
  scope: CompilePickerScope;
  onCancel: () => void;
  onCreated: (_uri: string) => void;
}) {
  const labels = hitlLabels(useLocale());
  const id = useId();
  const anchor = useRef<HTMLElement>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!scope.client || busy) return;
    const uri = childDirectoryUri(parentUri, name);
    if (!uri) {
      setError(labels.createDirectoryNameInvalid);
      return;
    }
    setBusy(true);
    setError(undefined);
    const result = await createCompileDirectory(
      scope.client,
      uri,
      scope.requestOptions,
    );
    setBusy(false);
    if (result === 'created') {
      onCreated(uri);
      return;
    }
    setError(
      result === 'exists'
        ? labels.createDirectoryExists
        : labels.createDirectoryFailed,
    );
  };
  return (
    <Modal
      open
      title={labels.createDirectoryTitle}
      triggerRef={anchor}
      onClose={busy ? undefined : onCancel}
      className="ov-viking-bot__compile-directory-dialog"
    >
      <h2 className="ov-context-picker__title">
        {labels.createDirectoryTitle}
      </h2>
      <div className="ov-context-picker__content">
        <p className="ov-viking-bot__compile-directory-parent">
          {labels.createDirectoryParent(parentUri)}
        </p>
        <label className="ov-viking-bot__compile-directory-label" htmlFor={id}>
          {labels.createDirectoryName}
        </label>
        <Input
          id={id}
          value={name}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          aria-invalid={Boolean(error)}
          aria-describedby={`${id}-hint${error ? ` ${id}-error` : ''}`}
          onChange={(event) => {
            setName(event.currentTarget.value);
            setError(undefined);
          }}
        />
        <p id={`${id}-hint`} className="ov-viking-bot__compile-directory-hint">
          {labels.createDirectoryNameHint}
        </p>
        {error ? (
          <p
            id={`${id}-error`}
            role="alert"
            className="ov-context-picker__error"
          >
            {error}
          </p>
        ) : null}
      </div>
      <div className="ov-viking-bot__create-directory-actions">
        <Button disabled={busy} onClick={onCancel}>
          {labels.back}
        </Button>
        <Button
          type="primary"
          loading={busy}
          disabled={busy || !name.trim()}
          onClick={() => void submit()}
        >
          {labels.createDirectoryAndSelect}
        </Button>
      </div>
    </Modal>
  );
}
