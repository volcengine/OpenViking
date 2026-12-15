import type { ReactNode } from 'react';
import type { OvClient, OvRequestOptions } from '../../../client/types.js';
import type { ContextPickerEntry } from '../../../components/context-picker/index.js';
import { useLocale } from '../../../shared/locale-context.js';
import { ScopedModal } from '../../../shared/feedback/scoped-modal.js';
import { hitlLabels } from './locales.js';
import type { CompilePickerProps } from './picker-types.js';
import { SkillUploadPanel } from './skill-upload.js';

export function CompileSkillDialog({
  picker,
  question,
  triggerRef,
  onCancel,
  uploading,
  client,
  requestOptions,
  uploadBusy,
  setUploadBusy,
  setUploading,
  onUpload,
}: Pick<CompilePickerProps, 'question' | 'triggerRef' | 'onCancel'> & {
  picker: ReactNode;
  uploading: boolean;
  client?: OvClient;
  requestOptions?: OvRequestOptions;
  uploadBusy: boolean;
  setUploadBusy: (busy: boolean) => void;
  setUploading: (open: boolean) => void;
  onUpload: (entry: ContextPickerEntry) => void;
}) {
  const locale = useLocale();
  const labels = hitlLabels();
  const showUpload = uploading && Boolean(client);
  const back = () => {
    setUploadBusy(false);
    setUploading(false);
  };
  return (
    <ScopedModal
      open
      locale={locale}
      title={
        showUpload
          ? labels.skillUploadTitle
          : (question ?? labels.wikiSkillPickerTitle)
      }
      triggerRef={triggerRef}
      onClose={uploadBusy ? undefined : showUpload ? back : onCancel}
      className={[
        'ov-context-picker',
        'ov-viking-bot__skill-dialog',
        showUpload
          ? 'ov-viking-bot__compile-skill-upload'
          : 'ov-viking-bot__skill-picker',
      ].join(' ')}
    >
      {showUpload && client ? (
        <SkillUploadPanel
          client={client}
          options={requestOptions}
          busy={uploadBusy}
          setBusy={setUploadBusy}
          onCancel={back}
          onUploaded={(entry) => {
            onUpload(entry);
            back();
          }}
        />
      ) : (
        picker
      )}
    </ScopedModal>
  );
}
