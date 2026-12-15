import { Button } from '@arco-design/web-react';

import { useLang } from '@rspress/core/runtime';
import { useState, type ReactNode } from 'react';
import { LibraryIcon, SpaceIcon, UserIcon } from '@openviking/react/icons';
import {
  ScopeSwitcher,
  ScopeSelector,
  type ScopeSwitcherOption,
  type ScopeSelectorPanelSlotProps,
} from '@openviking/react/components/scope-switcher';
import '@openviking/react/components/scope-switcher/style.css';

function Shell({
  title,
  action,
  footer,
  children,
}: {
  title: string;
  action?: string;
  footer: string[];
  children: ReactNode;
}) {
  const zh = useLang() === 'zh';
  const [selected, setSelected] = useState('');
  return (
    <div className="ov-demo-scope-panel">
      <div className="ov-demo-scope-panel__header">
        <strong>{title}</strong>
        {action && (
          <Button size="small" type="text" onClick={() => setSelected(action)}>
            {action}
          </Button>
        )}
      </div>
      {children}
      <div className="ov-demo-scope-panel__footer">
        {footer.map((label) => (
          <Button
            key={label}
            type="text"
            size="small"
            onClick={() => setSelected(label)}
          >
            {label}
          </Button>
        ))}
      </div>
      {selected && (
        <span className="ov-demo-hint" role="status">
          {zh ? '模拟操作' : 'Demo action'} · {selected}
        </span>
      )}
    </div>
  );
}

const libraries: ScopeSwitcherOption[] = [
  {
    id: 'research',
    label: 'Research',
    icon: <LibraryIcon name="research" />,
  },
  {
    id: 'support',
    label: 'Support',
    icon: <LibraryIcon name="support" />,
  },
];
const spaces: ScopeSwitcherOption[] = [
  { id: 'default', label: 'default', icon: <SpaceIcon /> },
  { id: 'analytics', label: 'analytics', icon: <SpaceIcon /> },
];
const users: ScopeSwitcherOption[] = [
  { id: 'default', label: 'default', icon: <UserIcon /> },
  { id: 'liyanong', label: 'liyanong', icon: <UserIcon /> },
];

function LibraryPanel({ search, list }: ScopeSelectorPanelSlotProps) {
  const zh = useLang() === 'zh';
  return (
    <Shell
      title={zh ? '全部库' : 'Libraries'}
      action={zh ? '创建' : 'Create'}
      footer={zh ? ['库设置', '查看账单'] : ['Library settings', 'Billing']}
    >
      {search}
      {list}
    </Shell>
  );
}

function SpacePanel({ list }: ScopeSelectorPanelSlotProps) {
  const zh = useLang() === 'zh';
  return (
    <Shell
      title={zh ? '选择数据空间' : 'Choose a space'}
      footer={[zh ? '管理空间' : 'Manage spaces']}
    >
      {list}
    </Shell>
  );
}

function UserPanel({ list }: ScopeSelectorPanelSlotProps) {
  const zh = useLang() === 'zh';
  return (
    <Shell
      title={zh ? '选择用户' : 'Choose a user'}
      footer={[zh ? '管理用户' : 'Manage users']}
    >
      {list}
    </Shell>
  );
}

export default function ScopeSwitcherPanel() {
  const componentLocale = useLang() === 'zh' ? 'zh-CN' : 'en-US';
  const [library, setLibrary] = useState('research');
  const [space, setSpace] = useState('default');
  const [user, setUser] = useState('default');
  const [keyword, setKeyword] = useState('');

  const matches = (option: ScopeSwitcherOption) =>
    option.label.toLocaleLowerCase().includes(keyword.toLocaleLowerCase());

  return (
    <div className="ov-demo-scope">
      <ScopeSwitcher locale={componentLocale}>
        <ScopeSelector
          identity={{
            ariaLabel:
              componentLocale === 'zh-CN' ? '切换库' : 'Switch library',
          }}
          selectedKey={library}
          options={libraries}
          visibleOptions={libraries.filter(matches)}
          total={libraries.length}
          query={keyword}
          onQueryChange={setKeyword}
          onSelectionChange={setLibrary}
          slots={{ panel: LibraryPanel }}
        />
        <ScopeSelector
          identity={{
            ariaLabel:
              componentLocale === 'zh-CN'
                ? '切换数据空间'
                : 'Switch data space',
          }}
          selectedKey={space}
          options={spaces}
          onSelectionChange={setSpace}
          slots={{ panel: SpacePanel }}
        />
        <ScopeSelector
          identity={{
            ariaLabel: componentLocale === 'zh-CN' ? '切换用户' : 'Switch user',
          }}
          selectedKey={user}
          options={users}
          onSelectionChange={setUser}
          slots={{ panel: UserPanel }}
        />
      </ScopeSwitcher>
    </div>
  );
}
