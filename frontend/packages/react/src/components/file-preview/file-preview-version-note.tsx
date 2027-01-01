import { Button } from '@arco-design/web-react';
import { useId, useState, type RefObject } from 'react';

import { ScopedModal } from '../../shared/feedback/scoped-modal.js';

import type { FilePreviewLabels } from './types.js';

export function FilePreviewVersionNote({
  text,
  triggerRef,
  onClose,
  onConfirm,
}: {
  text: Required<FilePreviewLabels>;
  triggerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  onConfirm: (note: string) => void;
}) {
  const id = useId();
  const [note, setNote] = useState('');
  return (
    <ScopedModal
      open
      title={text.versionNoteTitle}

      triggerRef={triggerRef}
      onClose={onClose}
      className="ov-file-preview-version-note"
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onConfirm(note.trim());
        }}
      >
        <h2>{text.versionNoteTitle}</h2>
        <label htmlFor={id}>{text.versionNoteLabel}</label>
        <textarea
          id={id}
          data-autofocus
          maxLength={1000}
          placeholder={text.versionNotePlaceholder}
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
        <div className="ov-file-preview-version-note__actions">
          <Button onClick={onClose}>{text.versionNoteCancel}</Button>
          <Button type="primary" htmlType="submit">
            {text.versionNoteConfirm}
          </Button>
        </div>
      </form>
    </ScopedModal>
  );
}
