import { OV_PATHS } from '../../../client/paths.js';
import type { OvClient, OvRequestOptions } from '../../../client/types.js';
import type { FsEntry } from '../../../shared/directory-tree/types.js';
import { nameFromUri } from '../../../shared/directory-tree/rows.js';
import { mimeTypeOf, withPreviewMimeType } from '../fs-file-kind.js';

export type Thumbnail = { image?: string; peaks?: number[]; duration?: string };

export function segmentFrame(entries: FsEntry[], complete: boolean) {
  if (!complete) return;
  const files = entries.filter((e) => !e.isDir);
  if (
    !files.some((e) => nameFromUri(e.uri) === 'segment_info.json') ||
    files.filter((e) => mimeTypeOf(e.uri).startsWith('video/')).length !== 1
  )
    return;
  return files
    .filter(
      (e) =>
        /^frame_.*\.(jpg|jpeg|png|webp)$/i.test(nameFromUri(e.uri)) &&
        eligible(e),
    )
    .sort((a, b) =>
      a.uri.localeCompare(b.uri, undefined, { numeric: true }),
    )[0];
}

// The download endpoint returns the whole file, including for audio and video.
export function eligible(entry: FsEntry) {
  const kind = mimeTypeOf(entry.uri).split('/')[0];
  const limit =
    kind === 'audio' ? 3 : kind === 'video' ? 8 : kind === 'image' ? 5 : 0;
  return (
    !entry.isDir &&
    entry.access !== 'denied' &&
    entry.access !== 'container' &&
    !!entry.size &&
    entry.size > 0 &&
    entry.size <= limit * 1024 * 1024
  );
}

function clock(time: number) {
  return Number.isFinite(time)
    ? Math.floor(time / 60) +
        ':' +
        String(Math.floor(time % 60)).padStart(2, '0')
    : undefined;
}

async function render(blob: Blob, signal: AbortSignal): Promise<Thumbnail> {
  if (blob.type.startsWith('audio/')) {
    const context = new OfflineAudioContext(1, 1, 8000);
    const audio = await context.decodeAudioData(await blob.arrayBuffer());
    signal.throwIfAborted();
    const channel = audio.getChannelData(0);
    const peaks = Array.from({ length: 40 }, (_, i) => {
      let peak = 0;
      for (
        let j = Math.floor((i * channel.length) / 40);
        j < ((i + 1) * channel.length) / 40;
        j += 4
      )
        peak = Math.max(peak, Math.abs(channel[j]));
      return peak;
    });
    const max = Math.max(0.001, ...peaks);
    return {
      peaks: peaks.map((v) => v / max),
      duration: clock(audio.duration),
    };
  }
  const source = blob.type.startsWith('video/')
    ? document.createElement('video')
    : new Image();
  const url = URL.createObjectURL(blob);
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => reject(new Error('Media unavailable'));
      signal.addEventListener('abort', fail, { once: true });
      source.onerror = fail;
      if (source instanceof HTMLVideoElement) {
        source.muted = true;
        source.playsInline = true;
        source.onloadeddata = () => resolve();
      } else source.onload = () => resolve();
      source.src = url;
    });
    signal.throwIfAborted();
    const video = source instanceof HTMLVideoElement;
    const w = video ? source.videoWidth : source.naturalWidth;
    const h = video ? source.videoHeight : source.naturalHeight;
    const scale = Math.min(320 / w, 192 / h, 1);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas unavailable');
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    return {
      image: canvas.toDataURL('image/webp', 0.84),
      duration: video ? clock(source.duration) : undefined,
    };
  } finally {
    source.removeAttribute('src');
    if (source instanceof HTMLVideoElement) source.load();
    URL.revokeObjectURL(url);
  }
}

// Limit concurrent downloads per grid. A segment poster and its image share a job.
export function thumbnailQueue(client: OvClient, options?: OvRequestOptions) {
  const pending = new Map<string, Promise<Thumbnail>>();
  const waiting: Array<() => void> = [];
  let active = 0;
  return (uri: string) => {
    const existing = pending.get(uri);
    if (existing) return existing;
    const job = (async () => {
      if (active >= 3)
        await new Promise<void>((resolve) => waiting.push(resolve));
      active++;
      try {
        options?.signal?.throwIfAborted();
        const timeout = AbortSignal.timeout(15000);
        const signal = options?.signal
          ? AbortSignal.any([options.signal, timeout])
          : timeout;
        const blob = await client.request<Blob>({
          method: 'GET',
          path: OV_PATHS.contentDownload,
          query: { uri },
          responseType: 'blob',
          options: { ...options, signal },
        });
        signal.throwIfAborted();
        const typed = await withPreviewMimeType(blob, mimeTypeOf(uri));
        signal.throwIfAborted();
        return await render(typed, signal);
      } finally {
        active--;
        waiting.shift()?.();
      }
    })();
    pending.set(uri, job);
    return job;
  };
}
