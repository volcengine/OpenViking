import { Button } from '@arco-design/web-react';

import { useLang } from '@rspress/core/runtime';
import { useState, type ReactNode } from 'react';
import { LibraryIcon, SpaceIcon, UserIcon } from '@openviking/react/icons';
import {
  ScopeSwitcher,
  ScopeSelector,
  type ScopeSwitcherOption,
} from '@openviking/react/components/scope-switcher';
import '@openviking/react/components/scope-switcher/style.css';

/**
 * 宿主自己排布面板内容：标题行带操作、底部入口与说明都由宿主渲染，组件只提供
 * 搜索框和列表。这里刻意只做展示，点击底部入口不触发路由。
 *
 * The host lays out the panel itself: the heading with its action and the footer
 * entries are host-rendered, and the component supplies only the search box and
 * the list. The footer here is presentational; a real host routes on click.
 */
function Shell({
  title,
  action,
  footer,
  children,
}: {
  title: string;
  action?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="ov-demo-scope-panel">
      <div className="ov-demo-scope-panel__header">
        <span className="ov-demo-scope-panel__title">{title}</span>
        {action}
      </div>
      {children}
      {footer && (
        <>
          <div className="ov-demo-scope-panel__divider" />
          <div className="ov-demo-scope-panel__footer">{footer}</div>
        </>
      )}
    </div>
  );
}

const libraries: ScopeSwitcherOption[] = [
  {
    id: 'research',
    label: '星河电商研发库',
    icon: <LibraryIcon name="research" />,
    description: '企业版',
  },
  {
    id: 'support',
    label: 'Support library',
    icon: <LibraryIcon name="support" />,
    description: '个人版',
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

export default function ScopeSwitcherPanel() {
  const componentLocale = useLang() === 'zh' ? 'zh-CN' : 'en-US';
  const [library, setLibrary] = useState('research');
  const [space, setSpace] = useState('default');
  const [user, setUser] = useState('default');
  const [keyword, setKeyword] = useState('');

  const matches = (option: ScopeSwitcherOption) =>
    option.label.toLocaleLowerCase().includes(keyword.toLocaleLowerCase());

  return (
    <div style={{ minHeight: 380 }}>
      <ScopeSwitcher locale={componentLocale}>
        <ScopeSelector
          locale={componentLocale}
          kind="selectable"
          identity={{ key: 'library', ariaLabel: 'Switch library' }}
          data={{
            selectedId: library,
            options: libraries.filter(matches),
            total: libraries.length,
          }}
          state={{ searchKeyword: keyword }}
          actions={{
            onSearchKeywordChange: setKeyword,
            onSelect: (option) => setLibrary(option.id),
          }}
          slots={{
            renderPanel: ({ search, list }) => (
              <Shell
                title="全部库"
                action={
                  <Button
                    size="mini"
                    type="text"
                    htmlType="button"
                    className="ov-demo-scope-panel__action"
                  >
                    创建
                  </Button>
                }
                footer={
                  <>
                    <Button
                      htmlType="button"
                      className="ov-demo-scope-panel__footer-item"
                    >
                      库设置
                    </Button>
                    <Button
                      htmlType="button"
                      className="ov-demo-scope-panel__footer-item"
                    >
                      查看账单
                    </Button>
                  </>
                }
              >
                {search}
                {list}
              </Shell>
            ),
          }}
        />
        <ScopeSelector
          locale={componentLocale}
          kind="selectable"
          identity={{ key: 'space', ariaLabel: 'Switch data space' }}
          data={{ selectedId: space, options: spaces }}
          actions={{ onSelect: (option) => setSpace(option.id) }}
          slots={{
            renderPanel: ({ list }) => (
              <Shell
                title="选择数据空间"
                footer={
                  <Button
                    htmlType="button"
                    className="ov-demo-scope-panel__footer-item"
                  >
                    管理空间
                  </Button>
                }
              >
                {list}
              </Shell>
            ),
          }}
        />
        <ScopeSelector
          locale={componentLocale}
          kind="selectable"
          identity={{ key: 'user', ariaLabel: 'Switch user' }}
          data={{ selectedId: user, options: users }}
          actions={{ onSelect: (option) => setUser(option.id) }}
          slots={{
            renderPanel: ({ list }) => (
              <Shell
                title="选择 User"
                footer={
                  <Button
                    htmlType="button"
                    className="ov-demo-scope-panel__footer-item"
                  >
                    管理 User
                  </Button>
                }
              >
                {list}
              </Shell>
            ),
          }}
        />
      </ScopeSwitcher>
      <style>{`
        .ov-demo-scope-panel { display: flex; flex-direction: column; gap: 4px; width: 100%; }
        .ov-demo-scope-panel__header { display: flex; align-items: center; justify-content: space-between; padding: 0 8px; min-height: 22px; }
        .ov-demo-scope-panel__title { font-size: 12px; font-weight: 500; line-height: 20px; color: var(--ov-ui-color-text-3, var(--ov-ui-text-3-default)); }

        .ov-demo-scope-panel__divider { height: 1px; margin: 4px 0; background: var(--ov-ui-color-border-2, var(--ov-ui-border-2-default)); }
        .ov-demo-scope-panel__footer { display: flex; flex-direction: column; }


        .ov-demo-scope-panel__footer-item { padding: 6px 8px; border: 0; border-radius: 6px; background: transparent; color: var(--ov-ui-color-text-2, var(--ov-ui-text-2-default)); font: inherit; font-size: 13px; line-height: 22px; text-align: start; cursor: pointer; }
        .ov-demo-scope-panel__footer-item:hover { background: var(--ov-ui-color-bg-5, var(--ov-ui-bg-5-default)); }
      `}</style>
    </div>
  );
}
