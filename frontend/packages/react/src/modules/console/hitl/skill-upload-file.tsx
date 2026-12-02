import MarkdownIcon from '../../../../../icons/svg/skill-upload-markdown.svg?react';
import RemoveIcon from '../../../../../icons/svg/viking-bot/remove.svg?react';
import { useLocale } from '../../../shared/locale-context.js';
import { Button } from '../../../shared/primitives/button/button.js';
import { hitlLabels } from './locales.js';

const bytesPerKilobyte = 1024;

function formatFileSize(bytes: number) {
  if (bytes < bytesPerKilobyte) {
    return `${bytes} B`;
  }
  const kilobytes = bytes / bytesPerKilobyte;
  if (kilobytes < bytesPerKilobyte) {
    return `${kilobytes.toFixed(2)} KB`;
  }
  return `${(kilobytes / bytesPerKilobyte).toFixed(2)} MB`;
}

export function SkillUploadFile({
  file,
  busy,
  onRemove,
}: {
  file: File;
  busy: boolean;
  onRemove: () => void;
}) {
  const labels = hitlLabels(useLocale());

  return (
    <div className="ov-viking-bot__compile-skill-file">
      <MarkdownIcon aria-hidden="true" />
      <div className="ov-viking-bot__compile-skill-file-meta">
        <span title={file.name}>{file.name}</span>
        <span>{formatFileSize(file.size)}</span>
      </div>
      {busy ? (
        <span role="status">{labels.skillFileUploading}</span>
      ) : (
        <Button
          type="text"
          size="small"
          icon={<RemoveIcon aria-hidden="true" />}
          aria-label={labels.removeSkillFile}
          onClick={onRemove}
        />
      )}
    </div>
  );
}
