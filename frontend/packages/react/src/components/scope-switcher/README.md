# ScopeSwitcher

English / [中文](README_CN.md)

A scope breadcrumb made of independent selectors: `ScopeSwitcher` lays them out, and each level, such as library, data space or user, is a `ScopeSelector` that shows the current value and switches it.

- Public entry: `@openviking/react/components/scope-switcher`, styles `@openviking/react/components/scope-switcher/style.css`
- Docs: [Component docs](../../../../../docs/docs/en/components/scope-switcher.mdx)

Pass `options`, `selectedKey` and `onSelectionChange` for selection. Pass only `trigger={{ label }}` for a fixed level.

## Embedding a scope list

Use `ScopeSelector` for a standalone switcher. For an existing popup or a panel containing multiple lists, import `ScopeOptionList` from `@openviking/react/components/scope-switcher`. The parent owns layout, styling, initial focus and the selected ID. Search results never replace that ID.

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
