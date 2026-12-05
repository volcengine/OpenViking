import type { KeyboardEvent } from 'react';
import ChevronIcon from '../../../../../icons/svg/chevron-right.svg?react';

export function handleImageArrow(
  event: KeyboardEvent<HTMLDialogElement>,
  previous?: () => void,
  next?: () => void,
) {
  const move =
    event.key === 'ArrowLeft'
      ? previous
      : event.key === 'ArrowRight'
        ? next
        : undefined;
  if (move) {
    event.preventDefault();
    move();
  }
}

export function FilePreviewImageNavigation({
  previous,
  next,
  previousLabel,
  nextLabel,
}: {
  previous?: () => void;
  next?: () => void;
  previousLabel: string;
  nextLabel: string;
}) {
  return (
    <>
      <button
        className="ov-file-preview__image-dialog-arrow ov-file-preview__image-dialog-arrow--previous"
        type="button"
        aria-label={previousLabel}
        aria-disabled={!previous}
        onClick={previous}
      >
        <ChevronIcon width={24} height={24} aria-hidden="true" />
      </button>
      <button
        className="ov-file-preview__image-dialog-arrow ov-file-preview__image-dialog-arrow--next"
        type="button"
        aria-label={nextLabel}
        aria-disabled={!next}
        onClick={next}
      >
        <ChevronIcon width={24} height={24} aria-hidden="true" />
      </button>
    </>
  );
}
