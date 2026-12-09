import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test } from 'rstack/test';

import { MDRendererLight } from '../src/components/markdown-renderer';

describe('MDRendererLight', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  test('renders headings, GFM tables and fenced code blocks', () => {
    const markdown = [
      '# Title',
      '',
      '| Name | Value |',
      '| --- | --- |',
      '| alpha | 1 |',
      '',
      '```ts',
      'const x = 42;',
      '```',
    ].join('\n');

    act(() => {
      root.render(<MDRendererLight markdown={markdown} />);
    });

    expect(container.querySelector('h1')?.textContent).toContain('Title');
    expect(container.querySelector('table')?.textContent).toContain('alpha');
    expect(container.textContent).toContain('const x = 42;');
  });

  test('sanitizes dangerous raw HTML scripts and event handlers', () => {
    const unsafe =
      'Safe text <script>window.__xss = 1</script><img src="x" onerror="window.__xss=2" />';

    act(() => {
      root.render(<MDRendererLight markdown={unsafe} />);
    });

    expect(container.textContent).toContain('Safe text');
    expect(container.querySelector('script')).toBeNull();
    const img = container.querySelector('img');
    expect(img?.getAttribute('onerror') ?? null).toBeNull();
  });
});
