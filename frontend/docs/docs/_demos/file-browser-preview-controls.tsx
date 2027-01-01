import { Checkbox, Select } from '@arco-design/web-react';
import { useMemo, useRef, useState } from 'react';

import { offlineFetch } from '#file-browser-basic-data';
import type { FileBrowserPreviewActions } from '@openviking/react/modules/file-browser';

export function usePreviewControls(locale: 'zh-CN' | 'en-US') {
  const text =
    locale === 'zh-CN'
      ? {
          actions: '预览操作区',
          default: '内置操作',
          append: '追加宿主操作',
          hidden: '隐藏操作项',
          limited: '仅保留下载与历史',
          extra: '宿主操作',
          simulate: '模拟删除失败',
          demo: '离线模拟：仅修改本页数据，刷新页面可恢复；历史、配置及 ovpack 使用原生接口形状的模拟数据。',
        }
      : {
          actions: 'Preview actions',
          default: 'Built-in actions',
          append: 'Append host actions',
          hidden: 'Hide action items',
          limited: 'Keep download & history only',
          extra: 'Host action',
          simulate: 'Simulate deletion failure',
          demo: 'Offline simulation: only page data changes; reload to restore. History, configuration and ovpack use simulated native API responses.',
        };
  const [mode, setMode] = useState('default');
  const [fail, setFail] = useState(false);
  const failRef = useRef(false);
  failRef.current = fail;
  const [hint, setHint] = useState<{ kind: 'extra' }>();
  const fetch = useMemo(
    () => (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'DELETE' && failRef.current)
        return Promise.resolve(
          new Response(
            JSON.stringify({
              status: 'error',
              error: {
                code: 'DEMO_DELETE_FAILED',
                message: 'Demo deletion unavailable',
              },
            }),
            {
              status: 503,
              headers: {
                'content-type': 'application/json',
                'x-request-id': 'demo-delete-request',
              },
            },
          ),
        );
      return offlineFetch(input, init);
    },
    [],
  );
  const previewActions: FileBrowserPreviewActions = {
    items:
      mode === 'append'
        ? (context) => [
            ...context.defaultActions,
            [
              {
                key: 'host',
                icon: <span aria-hidden="true">↗</span>,
                label: text.extra,
                onClick: () => setHint({ kind: 'extra' }),
              },
            ],
          ]
        : mode === 'hidden'
          ? []
          : mode === 'limited'
            ? (context) =>
                context.defaultActions
                  .flatMap((entry) => ('key' in entry ? [entry] : entry))
                  .filter(
                    (item) => item.key === 'download' || item.key === 'history',
                  )
            : undefined,
  };
  return {
    fetch,
    previewActions,
    controls: (
      <>
        <div className="ov-demo-field">
          {text.actions}{' '}
          <Select
            aria-label={text.actions}
            style={{ width: 180, maxWidth: '100%' }}
            value={mode}
            onChange={(value) => {
              if (typeof value === 'string') setMode(value);
            }}
          >
            {(['default', 'append', 'hidden', 'limited'] as const).map(
              (value) => (
                <Select.Option key={value} value={value}>
                  {text[value]}
                </Select.Option>
              ),
            )}
          </Select>
        </div>{' '}
        <Checkbox checked={fail} onChange={(next) => setFail(next)}>
          {' '}
          {text.simulate}
        </Checkbox>
        <p>{text.demo}</p>
        {hint ? <p role="status">{text[hint.kind]}</p> : null}
      </>
    ),
  };
}
