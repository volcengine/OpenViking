import { Button } from '@arco-design/web-react';
import { useEffect, useRef, useState } from 'react';
import BackIcon from '../../../../../icons/svg/skill-upload-back.svg?react';
import UploadIcon from '../../../../../icons/svg/skill-upload-upload.svg?react';
import { useOvIdentity } from '../../../client/provider.js';
import { SkillUploadFile } from './skill-upload-file.js';
import { SkillUploadDirectory } from './skill-upload-directory.js';
import { OV_PATHS } from '../../../client/paths.js';
import type { OvClient, OvRequestOptions } from '../../../client/types.js';
import type { ContextPickerEntry } from '../../../components/context-picker/index.js';
import { useI18nRevision } from '../../../shared/locale-context.js';

import { useMessage } from '../../../shared/feedback/use-message.js';
import { hitlLabels } from './locales.js';
import { uploadedSkillEntry, type SkillResult } from './skill-upload-result.js';

export function SkillUploadPanel({
  client,
  options,
  busy,
  setBusy,
  onCancel,
  onUploaded,
}: {
  client: OvClient;
  options?: OvRequestOptions;
  busy: boolean;
  setBusy: (_busy: boolean) => void;
  onCancel: () => void;
  onUploaded: (_entry: ContextPickerEntry) => void;
}) {
  useI18nRevision();
  const labels = hitlLabels();
  const [showMessage, feedback, clearMessages] = useMessage();
  const userId = useOvIdentity(options).userId;
  const personalDirectory =
    typeof userId === 'string' && userId
      ? `viking://user/${encodeURIComponent(userId)}/skills`
      : 'viking://~/skills';
  const agentDirectory = 'viking://agent/skills';
  const [saveToAgent, setSaveToAgent] = useState(false);
  const destination = saveToAgent ? agentDirectory : personalDirectory;
  const fileInput = useRef<HTMLInputElement>(null);
  const upload = useRef<AbortController>(undefined);
  const [file, setFile] = useState<File>();
  // The file read and upload outlive the click handler. Closing the card or
  // changing scope unmounts this dialog and must cancel its pending upload.
  useEffect(
    () => () => {
      upload.current?.abort();
      setBusy(false);
    },
    [setBusy],
  );
  const choose = (items?: FileList | null) => {
    if (upload.current) {
      return;
    }
    const chosen =
      items?.length === 1 && items[0]?.name === 'SKILL.md'
        ? items[0]
        : undefined;
    setFile(chosen);
    clearMessages();
    if (items?.length && !chosen) {
      showMessage('error', { content: labels.skillFileInvalid });
    }
  };
  async function submit() {
    if (!file || upload.current) {
      return;
    }
    const controller = new AbortController();
    upload.current = controller;
    const signal = options?.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;
    setBusy(true);
    clearMessages();
    try {
      let data: string;
      try {
        data = await file.text();
      } catch {
        if (!signal.aborted) {
          showMessage('error', { content: labels.skillFileUnreadable });
        }
        return;
      }
      if (signal.aborted) {
        return;
      }
      let result: SkillResult;
      try {
        result = await client.request<SkillResult>({
          method: 'POST',
          path: OV_PATHS.skills,
          body: {
            data,
            wait: true,
            target_uri:
              destination === 'viking://~/skills' ? undefined : destination,
          },
          options: { ...options, signal },
        });
      } catch {
        // The scoped client publishes the original request error once.
        return;
      }
      if (signal.aborted) {
        return;
      }
      const entry = uploadedSkillEntry(result);
      if (!entry) {
        showMessage('error', { content: labels.skillUploadMissingPath });
        return;
      }
      onUploaded(entry);
    } finally {
      upload.current = undefined;
      if (!signal.aborted) {
        setBusy(false);
      }
    }
  }
  return (
    <>
      {feedback}
      <header className="ov-viking-bot__compile-skill-upload-header">
        <Button
          size="small"
          icon={<BackIcon />}
          aria-label={labels.back}
          disabled={busy}
          onClick={onCancel}
        />
        <h2>{labels.skillUploadTitle}</h2>
      </header>
      <div className="ov-context-picker__content">
        <div className="ov-viking-bot__compile-skill-upload-field">
          <span>{labels.skillFile}</span>
          {file ? (
            <SkillUploadFile
              file={file}
              busy={busy}
              onRemove={() => {
                setFile(undefined);
                clearMessages();
              }}
            />
          ) : (
            <Button
              type="outline"
              className="ov-viking-bot__compile-skill-drop"
              disabled={busy}
              onClick={() => fileInput.current?.click()}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                choose(event.dataTransfer.files);
              }}
            >
              <UploadIcon aria-hidden="true" />
              <span>{labels.chooseSkillFile}</span>
            </Button>
          )}
          <input
            ref={fileInput}
            hidden
            type="file"
            accept=".md"
            disabled={busy}
            onChange={(event) => {
              choose(event.currentTarget.files);
              event.currentTarget.value = '';
            }}
          />
        </div>
        <SkillUploadDirectory
          label={labels.skillSaveDirectory}
          directories={[personalDirectory, agentDirectory]}
          destination={destination}
          disabled={busy}
          onChange={(value) => setSaveToAgent(value === agentDirectory)}
        />
      </div>
      <div className="ov-context-picker__footer ov-viking-bot__compile-skill-upload-footer">
        <div className="ov-context-picker__actions">
          <Button disabled={busy} onClick={onCancel}>
            {labels.skillUploadCancel}
          </Button>
          <Button
            type="primary"
            loading={busy}
            disabled={busy || !file}
            onClick={() => void submit()}
          >
            {labels.skillUploadConfirm}
          </Button>
        </div>
      </div>
    </>
  );
}
