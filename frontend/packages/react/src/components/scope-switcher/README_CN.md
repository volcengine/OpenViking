# ScopeSwitcher

[English](README.md) / 中文

由多级独立选择器组成的作用域面包屑：`ScopeSwitcher` 负责排列，每一级（例如库、数据空间、用户）用一个 `ScopeSelector` 展示当前值并切换。

- 公开入口：`@openviking/react/components/scope-switcher`，样式 `@openviking/react/components/scope-switcher/style.css`
- 文档：[组件文档](../../../../../docs/docs/zh/components/scope-switcher.mdx)

最简可切换层级传入 `options`、`selectedKey` 和 `onSelectionChange`。只展示固定值时仅传 `trigger={{ label }}`。

## 在已有面板中嵌入作用域列表

独立选择使用 `ScopeSelector`。已有弹层或同一面板内有多组列表时，从 `@openviking/react/components/scope-switcher` 引入 `ScopeOptionList`。宿主负责布局、样式、初始焦点与当前选中 ID。搜索过滤不会改写当前值。

```tsx
import { ScopeOptionList } from '@openviking/react/components/scope-switcher';

import { useState } from 'react';
import '@openviking/react/components/scope-switcher/style.css';
export function Libraries() {
  const [selectedId, setSelectedId] = useState('a');
  const label = 'Libraries';
  const options = [
    { id: 'a', label: 'Alpha' },
    { id: 'b', label: 'Beta' },
  ];
  return (
    <ScopeOptionList
      aria-label={label}
      options={options}
      selectedKey={selectedId}
      onSelectionChange={setSelectedId}
    />
  );
}
```
