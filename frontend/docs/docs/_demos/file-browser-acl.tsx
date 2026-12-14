import { Checkbox, Select } from '@arco-design/web-react';

import { useLang } from '@rspress/core/runtime';
import { useState } from 'react';

import { OpenVikingProvider } from '@openviking/react/client';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import '@openviking/react/modules/file-browser/style.css';
import { ACL_URI, createAclDemo } from '#file-browser-acl-data';

export default function FileBrowserAclDemo() {
  const locale = useLang() === 'zh' ? 'zh-CN' : 'en-US';
  const zh = locale === 'zh-CN';
  const [demo] = useState(createAclDemo);
  const [filterDeniedEntries, setHideDeniedEntries] = useState(false);
  return (
    <div lang={locale}>
      <p>
        {zh
          ? '离线模拟数据 · 切换当前权限后点击刷新，不修改真实授权。'
          : 'Offline simulation · change the permission, then click Refresh. No real grants are changed.'}
      </p>
      <div
        style={{ display: 'flex', flexWrap: 'wrap', gap: 16, marginBottom: 16 }}
      >
        <Checkbox checked={filterDeniedEntries} onChange={setHideDeniedEntries}>
          {zh ? '隐藏无权限节点' : 'Hide denied entries'}
        </Checkbox>
        <Checkbox onChange={(next) => demo.setFailSave(next)}>
          {' '}
          {zh ? '模拟保存失败' : 'Simulate save failure'}
        </Checkbox>
        <Checkbox onChange={(next) => demo.setFailDirectory(next)}>
          {' '}
          {zh ? '模拟成员加载失败' : 'Simulate directory failure'}
        </Checkbox>
        <label
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 8,
            maxWidth: '100%',
          }}
        >
          {zh ? '当前权限 ' : 'Current permission '}
          <Select
            defaultValue={'manage'}
            onChange={(value: unknown) => {
              if (value === 'read' || value === 'write' || value === 'manage') {
                demo.setLevel(value);
              }
            }}
          >
            <Select.Option value="manage">
              {zh ? '可管理' : 'Can manage'}
            </Select.Option>
            <Select.Option value="write">
              {zh ? '可编辑' : 'Can edit'}
            </Select.Option>
            <Select.Option value="read">
              {zh ? '可阅读' : 'Can read'}
            </Select.Option>
          </Select>
        </label>
      </div>
      <div style={{ height: 580 }}>
        <OpenVikingProvider fetch={demo.fetch} accountId="demo" userId="alice">
          <FileBrowser
            acl
            filterDeniedEntries={filterDeniedEntries}
            locale={locale}
            rootUri="viking://resources"
            defaultUri={ACL_URI}
          />
        </OpenVikingProvider>
      </div>
    </div>
  );
}
