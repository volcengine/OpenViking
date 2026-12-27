import { useRef } from 'react';
import { useImageDialogMonitoring } from './use-image-dialog-monitoring.js';
import { FilePreviewImageDialogClose } from './image-dialog/close.js';
import {
  FilePreviewImageNavigation,
  handleImageArrow,
} from './image-dialog/navigation.js';
import { useImageGallery } from './image-dialog/use-gallery.js';
import type { FilePreviewFileTab, FilePreviewLabels } from './types.js';

export function FilePreviewNativeImage({
  attempt,
  imageKey,
  loadImageGallery,
  identity,
  reports,
  fileName,
  url,
  text,
  onReady,
  onFail,
}: {
  attempt: number;
  imageKey: string;
  loadImageGallery?: FilePreviewFileTab['loadImageGallery'];
  identity: object;
  reports: boolean;
  fileName: string;
  url: string;
  text: Required<FilePreviewLabels>;
  onReady: () => void;
  onFail: (_reportResource?: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const gallery = useImageGallery(imageKey, url, fileName, loadImageGallery);
  const imageDialog = useImageDialogMonitoring(dialog, identity, reports);
  return (
    <>
      <button
        className="ov-file-preview__image-button"
        type="button"
        aria-label={`${text.previewImage}: ${fileName}`}
        onClick={() => {
          const closed = !dialog.current?.open;
          dialog.current?.showModal();
          if (closed) {
            imageDialog.open();
            gallery.open();
          }
        }}
      >
        <img
          key={`${url}:${attempt}`}
          data-ov-preview-image
          src={url}
          alt={fileName}
          onLoad={onReady}
          onError={() => onFail()}
        />
      </button>
      <dialog
        ref={dialog}
        onClose={() => {
          gallery.reset();
          imageDialog.close();
        }}
        onKeyDown={(event) =>
          handleImageArrow(event, gallery.previous, gallery.next)
        }
        aria-busy={gallery.pending}
        className="ov-file-preview__image-dialog"
        aria-label={gallery.name ?? fileName}
      >
        <img
          ref={imageDialog.image}
          src={gallery.src}
          alt={gallery.name ?? fileName}
          onLoad={() => imageDialog.load()}
          onError={() => {
            if (!dialog.current?.open) {
              return;
            }
            if (gallery.src !== url) {
              gallery.markFailed();
              return;
            }
            onFail(false);
            imageDialog.fail();
          }}
        />
        {gallery.failed && <span role="status">{text.loadFailed}</span>}
        <FilePreviewImageDialogClose
          label={text.closePreview}
          onClose={() => dialog.current?.close()}
        />
        {gallery.hasNavigation && (
          <FilePreviewImageNavigation
            previous={gallery.previous}
            next={gallery.next}
            previousLabel={text.previousImage}
            nextLabel={text.nextImage}
          />
        )}
      </dialog>
    </>
  );
}
