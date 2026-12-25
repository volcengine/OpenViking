import { useEffect, useRef, useState, type ReactNode } from 'react';
import { type Thumbnail, thumbnailQueue } from './media.js';

import { useOvClient, useOvSignal } from '../../../client/provider.js';
import type { OvRequestOptions } from '../../../client/types.js';
import { scopeKeyOf } from '../../../shared/request/fs-scope.js';

type Loader = ReturnType<typeof thumbnailQueue>;
export function useThumbnailQueue(
  grid: boolean,
  uri: string,
  revision: number,
  options?: OvRequestOptions,
) {
  const client = useOvClient('local');
  const inherited = useOvSignal();
  const signal = options?.signal ?? inherited;
  const scope = scopeKeyOf(client, options);
  const ref = useRef(options);
  ref.current = options;
  const [load, setLoad] = useState<Loader>();
  // useEffect 必要性：为当前目录及请求作用域创建独立队列，切换视图、刷新或离开时取消下载。
  useEffect(() => {
    if (!client || !grid) {
      setLoad(undefined);
      return;
    }
    const controller = new AbortController();
    const active = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    const queue = thumbnailQueue(client, { ...ref.current, signal: active });
    setLoad(() => queue);
    return () => controller.abort();
  }, [grid, client, scope, signal, uri, revision]);
  return load;
}

export function MediaThumbnail({
  uri,
  load,
  video,
  children,
}: {
  uri?: string;
  load?: ReturnType<typeof thumbnailQueue>;
  video: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [data, setResult] = useState<{
    uri: string;
    load: Loader;
    value: Thumbnail;
  }>();
  const result =
    data && data.uri === uri && data.load === load ? data.value : undefined;
  // useEffect 必要性：仅在图标进入可见区域后请求媒体，卸载后忽略结果。
  useEffect(() => {
    const node = ref.current;
    if (!node || !uri || !load || !window.IntersectionObserver) return;
    let disposed = false;
    const observer = new window.IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting || disposed) return;
      observer.disconnect();
      void load(uri).then(
        (value) => {
          if (!disposed) setResult({ uri, load, value });
        },
        () => undefined,
      );
    });
    observer.observe(node);
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [uri, load]);
  return (
    <span className="ov-directory__thumbnail" aria-hidden="true" ref={ref}>
      {result?.image ? (
        <img src={result.image} alt="" />
      ) : result?.peaks ? (
        <svg viewBox="0 0 120 60" className="ov-directory__wave">
          {result.peaks.map((peak, i) => (
            <path
              key={i}
              d={`M${i * 3 + 1} ${30 - peak * 26}v${Math.max(1, peak * 52)}`}
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            />
          ))}
        </svg>
      ) : (
        children
      )}
      {result && (video || result.duration) && (
        <span className="ov-directory__duration">
          {video ? '▶ ' : ''}
          {result.duration}
        </span>
      )}
    </span>
  );
}
