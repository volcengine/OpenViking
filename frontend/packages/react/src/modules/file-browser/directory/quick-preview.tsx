import { useEffect, useRef, useState } from 'react';
import { useOvClient, useOvSignal } from '../../../client/provider.js';
import type { OvRequestOptions } from '../../../client/types.js';
import {
  FilePreview,
  type FilePreviewFileTab,
  type FilePreviewLabels,
} from '../../../components/file-preview/index.js';
import { scopeKeyOf } from '../../../shared/request/fs-scope.js';
import { FileBrowserFailure } from '../file-browser-failure.js';
import type { ResolvedLabels } from '../file-browser-labels.js';
import { readFile } from '../fs-read-file.js';

export function QuickPreview({
  uri,
  options,
  text,
  previewLabels,
}: {
  uri: string;
  options?: OvRequestOptions;
  text: ResolvedLabels;
  previewLabels?: FilePreviewLabels;
}) {
  const client = useOvClient('local');
  const inherited = useOvSignal();
  const signal = options?.signal ?? inherited;
  const scope = scopeKeyOf(client, options);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [tab, setTab] = useState<FilePreviewFileTab>();
  const [errorDetail, setErrorDetail] = useState<string>();
  const [attempt, retry] = useState(0);

  // useEffect 必要性：按当前文件 uri、请求作用域与重试次数向服务端读取只读文件内容；
  // 快速预览会在挂载、刷新版本号变化或手动重试时触发，渲染阶段不能直接发请求。
  // 依赖变化或组件卸载时通过 AbortController 中止在飞请求，忽略过期响应。
  useEffect(() => {
    if (!client) return;
    const controller = new AbortController();
    const active = signal
      ? AbortSignal.any([controller.signal, signal])
      : controller.signal;
    void readFile(client, uri, { ...optionsRef.current, signal: active }).then(
      ({ tab: loaded }) => {
        if (!active.aborted) setTab({ ...loaded, editing: undefined });
      },
      (cause: unknown) => {
        if (!active.aborted) {
          const message =
            cause instanceof Error ? cause.message : String(cause);
          setErrorDetail(message || String(cause));
        }
      },
    );
    return () => controller.abort();
  }, [client, uri, scope, signal, attempt]);

  if (errorDetail !== undefined)
    return (
      <FileBrowserFailure
        message={text.error}
        detail={errorDetail}
        retryLabel={text.retry}
        onRetry={() => {
          setErrorDetail(undefined);
          retry((value) => value + 1);
        }}
      />
    );
  return tab ? (
    <FilePreview tabs={[tab]} labels={previewLabels} />
  ) : (
    <span role="status">{text.loading}</span>
  );
}
