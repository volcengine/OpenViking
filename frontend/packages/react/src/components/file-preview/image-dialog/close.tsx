import CloseIcon from '../../../../../icons/svg/viking-bot/remove.svg?react';

export function FilePreviewImageDialogClose({
  label,
  onClose,
}: {
  label: string;
  onClose: () => void;
}) {
  return (
    <button
      className="ov-file-preview__image-dialog-close"
      type="button"
      aria-label={label}
      onClick={onClose}
    >
      <CloseIcon width={24} height={24} aria-hidden="true" />
    </button>
  );
}
