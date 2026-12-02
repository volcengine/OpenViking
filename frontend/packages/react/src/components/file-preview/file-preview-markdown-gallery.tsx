import { useCallback, useRef, useState, type MouseEvent } from 'react';
import type { Locale } from '../../shared/locale.js';
import { Button } from '../../shared/primitives/button/button.js';
import type { FilePreviewLabels } from './types.js';

export function useMarkdownImageGallery(
  text: Required<FilePreviewLabels>,
  locale?: Locale,
) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [images, setImages] = useState<HTMLImageElement[]>([]);
  const [index, setIndex] = useState(0);
  const openImage = useCallback((event: MouseEvent) => {
    const image = event.currentTarget;
    if (!(image instanceof HTMLImageElement) || !image.naturalWidth) {
      return;
    }

    const viewer = image.closest('.ov-file-preview__viewer');
    const imageClass = [...image.classList].find((name) =>
      name.endsWith('__image'),
    );
    const images =
      viewer && imageClass
        ? Array.from(viewer.querySelectorAll<HTMLImageElement>('img')).filter(
            (item) => item.classList.contains(imageClass) && item.currentSrc,
          )
        : [image];
    const index = images.indexOf(image);
    if (index < 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setImages(images);
    setIndex(index);
    dialog.current?.showModal();
  }, []);
  const image = images[index];
  const step = (delta: number) => {
    setIndex((current) =>
      Math.min(images.length - 1, Math.max(0, current + delta)),
    );
  };

  return {
    openImage,
    gallery: (
      <dialog
        ref={dialog}
        className="ov-file-preview__image-dialog ov-file-preview__markdown-gallery"
        aria-label={text.previewImage}
        onClose={() => setImages([])}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
            return;
          }
          event.preventDefault();
          step(event.key === 'ArrowLeft' ? -1 : 1);
        }}
      >
        {image && (
          <img
            key={index}
            src={image.currentSrc}
            alt={image.alt}
            width={Math.max(
              image.naturalWidth,
              Math.ceil(image.getBoundingClientRect().width),
            )}
          />
        )}
        <div className="ov-file-preview__markdown-gallery-actions">
          {images.length > 1 && (
            <>
              <Button
                size="small"
                disabled={index === 0}
                onClick={() => step(-1)}
              >
                {locale === 'zh-CN' ? '上一张' : 'Previous image'}
              </Button>
              <span aria-live="polite">
                {index + 1} / {images.length}
              </span>
              <Button
                size="small"
                disabled={index === images.length - 1}
                onClick={() => step(1)}
              >
                {locale === 'zh-CN' ? '下一张' : 'Next image'}
              </Button>
            </>
          )}
          <Button size="small" onClick={() => dialog.current?.close()}>
            {text.closePreview}
          </Button>
        </div>
      </dialog>
    ),
  };
}
