import { Checkbox, Button, Select } from '@arco-design/web-react';
import { useId, useMemo, useState } from 'react';
import { getI18n } from '@openviking/react/i18n';

import { FilePreview } from '@openviking/react/components/file-preview';
import type { FilePreviewFileTabSlots } from '@openviking/react/components/file-preview';
import '@openviking/react/components/file-preview/style.css';
import '#file-preview-actions.css';

export default function FilePreviewFallbacks() {
  const zh = Boolean(getI18n().language?.startsWith('zh'));
  const id = useId();
  const locale = zh ? 'zh-CN' : 'en-US';
  const text = zh
    ? {
        format: '文件类型',
        image: '图片',
        video: '视频',
        other: '不支持的格式',
        state: '状态',
        ready: '读取来源',
        loading: '加载中',
        missing: '没有来源',
        custom: '自定义状态',
        busy: '宿主加载状态',
        failed: '宿主读取失败状态',
        unsupported: '宿主无来源状态',
        download: '下载原文件',
        retry: '重试',
      }
    : {
        format: 'File type',
        image: 'Image',
        video: 'Video',
        other: 'Unsupported format',
        state: 'State',
        ready: 'Read source',
        loading: 'Loading',
        missing: 'No source',
        custom: 'Custom states',
        busy: 'Host loading state',
        failed: 'Host error state',
        unsupported: 'Host missing-source state',
        download: 'Download original',
        retry: 'Retry',
      };
  const [format, setFormat] = useState('image');
  const [state, setState] = useState('ready');
  const [custom, setCustom] = useState(true);
  // Invalid media deliberately exercises the error state without network requests.
  // The unsupported format retains these bytes for its original-file download.
  const file = useMemo(
    () =>
      state === 'missing'
        ? undefined
        : new Blob(
            [
              new Uint8Array([0, 1, 2, 3, 255]),
              `Example original file (${format})`,
            ],
            { type: 'application/octet-stream' },
          ),
    [state, format],
  );
  const slots: FilePreviewFileTabSlots | undefined = custom
    ? {
        loadingFallback: <p role="status">{text.busy}</p>,
        errorFallback: () => <p role="status">{text.failed}</p>,
        ...(state === 'missing'
          ? { unsupportedFallback: <p role="status">{text.unsupported}</p> }
          : {}),
        downloadFallback: ({ onDownload, onRetry }) => (
          <div>
            <Button size="small" onClick={onDownload}>
              {text.download}
            </Button>
            {onRetry ? (
              <Button size="small" onClick={onRetry}>
                {text.retry}
              </Button>
            ) : null}
          </div>
        ),
      }
    : undefined;
  return (
    <div lang={locale}>
      <div className="ov-demo-preview-actions__controls">
        <div className="ov-demo-field">
          {text.format}{' '}
          <Select
            aria-label={text.format}
            style={{ width: 180, maxWidth: '100%' }}
            id={`${id}-format`}
            value={format}
            onChange={(value) => {
              if (typeof value === 'string') setFormat(value);
            }}
          >
            <Select.Option value="image">{text.image}</Select.Option>
            <Select.Option value="video">{text.video}</Select.Option>
            <Select.Option value="unsupported">{text.other}</Select.Option>
          </Select>
        </div>{' '}
        <div className="ov-demo-field">
          {text.state}{' '}
          <Select
            aria-label={text.state}
            style={{ width: 180, maxWidth: '100%' }}
            id={`${id}-state`}
            value={state}
            onChange={(value) => {
              if (typeof value === 'string') setState(value);
            }}
          >
            <Select.Option value="ready">{text.ready}</Select.Option>
            <Select.Option value="loading">{text.loading}</Select.Option>
            <Select.Option value="missing">{text.missing}</Select.Option>
          </Select>
        </div>{' '}
        <Checkbox
          id={`${id}-custom`}
          checked={custom}
          onChange={(next) => setCustom(next)}
        >
          {' '}
          {text.custom}
        </Checkbox>
      </div>
      <div style={{ height: 800 }}>
        <FilePreview
          tabs={[
            {
              kind: 'file',
              key: 'fallback',
              loading: state === 'loading',
              slots,
              source: {
                fileName:
                  format === 'image'
                    ? 'sample.png'
                    : format === 'video'
                      ? 'sample.mp4'
                      : 'sample.zip',
                file,
              },
            },
          ]}
        />
      </div>
    </div>
  );
}
