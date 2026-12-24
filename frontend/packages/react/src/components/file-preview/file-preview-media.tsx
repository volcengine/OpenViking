import { opaqueIdentity } from '../../shared/monitoring/clock.js';
import { useMediaSource } from './use-media-source.js';
import { useMediaMonitoring } from './use-media-monitoring.js';
import { useRenderedMonitoring } from '../../shared/monitoring/context.js';
import type { FileViewerState } from '@openviking/agentic-ui/file-viewer/core';
import { useExposure } from '../../shared/analytics/use-exposure.js';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  FilePreviewFileTab,
  FilePreviewFileTabSlots,
  FilePreviewLabels,
  FilePreviewSource,
} from './types.js';
import {
  LoadFailedState,
  LoadingState,
  UnsupportedState,
} from './file-preview-state.js';
import { FilePreviewImageFrame } from './file-preview-image-frame.js';
import { FilePreviewNativeImage } from './file-preview-native-image.js';
import { FilePreviewVideoLayout } from './file-preview-video-layout.js';

export { mediaKind } from './media-kind.js';

/** Native images/video do not initialize FileViewer or its media adapters. */
export function FilePreviewMedia({
  source,
  kind,
  imageKey,
  videoDetails,
  loading = false,
  loadImageGallery,
  text,
  slots,
  reports = true,
  onStateChange,
}: {
  reports?: boolean;
  onStateChange?: (
    _state: FileViewerState,
    _error?: unknown,
    _reason?: 'retry',
  ) => void;
  source: FilePreviewSource;
  kind: 'image' | 'video';
  imageKey: string;
  videoDetails?: FilePreviewFileTab['videoDetails'];
  loading?: boolean;
  loadImageGallery?: FilePreviewFileTab['loadImageGallery'];
  text: Required<FilePreviewLabels>;
  slots?: FilePreviewFileTabSlots;
}) {
  const { owner, url, blob } = useMediaSource(source, kind, loading);
  const [status, setStatus] = useState<{
    owner: typeof owner;
    failed?: boolean;
    loaded?: boolean;
    metadataLoaded?: boolean;
    error?: unknown;
  }>();
  const [attempt, setAttempt] = useState(0);
  const video = useRef<HTMLVideoElement>(null);
  const [playhead, setPlayhead] = useState<{
    owner: typeof owner;
    ms: number;
  }>();
  const enabled = useRenderedMonitoring();
  const failed = !loading && status?.owner === owner && status.failed;
  const retry = () => {
    onStateChange?.('loading', undefined, 'retry');
    setStatus(undefined);
    setAttempt((value) => value + 1);
  };
  const loaded = !loading && status?.owner === owner && status.loaded;
  const exposure = useExposure(
    'file_preview_content_show',
    owner,
    undefined,
    Boolean(loaded && !failed),
  );
  const sourceIdentity = useMemo(() => opaqueIdentity(owner), [owner]);
  const identity = useMemo(
    () => opaqueIdentity(owner, attempt),
    [owner, attempt],
  );
  useMediaMonitoring(
    kind,
    identity,
    !!url && reports,
    Boolean(loaded || (status?.owner === owner && status.metadataLoaded)),
    status?.owner === owner ? status.error : undefined,
    { sourceIdentity, generation: attempt, bound: !!url },
  );
  if (failed) {
    const Fallback = slots?.errorFallback;
    if (Fallback === null) return null;
    return Fallback ? (
      <Fallback reset={retry} />
    ) : (
      <LoadFailedState text={text} onRetry={retry} />
    );
  }
  if (!loading && !blob && !url) {
    return slots?.unsupportedFallback ?? <UnsupportedState text={text} />;
  }
  const fail = (reportResource = true) => {
    const error =
      enabled && reportResource
        ? new Error('Media resource could not be loaded')
        : undefined;
    setStatus({ owner, failed: true, error });
    onStateChange?.('error', error);
  };
  const ready = () => {
    setStatus({ owner, loaded: true });
    onStateChange?.('ready');
  };
  const details = kind === 'video' && url ? videoDetails : undefined;
  const media = (toggle?: ReactNode) => (
    <div
      ref={exposure}
      className={
        details
          ? 'ov-file-preview__media ov-file-preview__media--video-details'
          : 'ov-file-preview__media'
      }
      aria-busy={!loaded}
    >
      {kind === 'image' &&
        !loaded &&
        (slots?.loadingFallback ?? <LoadingState text={text} />)}
      {url &&
        (kind === 'image' ? (
          <FilePreviewNativeImage
            key={imageKey}
            imageKey={imageKey}
            loadImageGallery={loadImageGallery}
            attempt={attempt}
            identity={identity}
            reports={reports}
            fileName={source.fileName}
            url={url}
            text={text}
            onReady={ready}
            onFail={fail}
          />
        ) : (
          // Blob previews can wait for a decoded frame. URL sources keep metadata-only preloading.
          // eslint-disable-next-line jsx-a11y/media-has-caption -- Uploaded files may have no caption track.
          <video
            ref={video}
            key={`${url}:${attempt}`}
            src={url}
            controls
            controlsList={details ? 'nodownload nofullscreen' : 'nodownload'}
            preload={blob ? 'auto' : 'metadata'}
            aria-label={source.fileName}
            onLoadedMetadata={
              blob ? () => setStatus({ owner, metadataLoaded: true }) : ready
            }
            onLoadedData={blob ? ready : undefined}
            onTimeUpdate={
              details
                ? (event) =>
                    setPlayhead({
                      owner,
                      ms: event.currentTarget.currentTime * 1000,
                    })
                : undefined
            }
            onError={() => fail()}
          />
        ))}
      {toggle}
    </div>
  );
  return (
    <FilePreviewImageFrame>
      {kind === 'video' && !loaded && (
        <div className="ov-file-preview__video-loading">
          {slots?.loadingFallback ?? <LoadingState text={text} />}
        </div>
      )}
      {kind === 'image'
        ? media()
        : url && (
            <FilePreviewVideoLayout
              key={url}
              details={details}
              fileName={source.fileName}
              text={text}
              ready={Boolean(loaded)}
              timeMs={playhead?.owner === owner ? playhead.ms : 0}
              player={video}
            >
              {media}
            </FilePreviewVideoLayout>
          )}
    </FilePreviewImageFrame>
  );
}
