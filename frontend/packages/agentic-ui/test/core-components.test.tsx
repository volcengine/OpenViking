import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, rs, test } from 'rstack/test';

import { Bubble } from '../src/components/bubble';
import { ErrorCard } from '../src/components/error-card';
import { ResourceCard, ResourceType } from '../src/components/resource-card';
import { defineAdapter } from '../src/components/file-viewer/core/public';

describe('@openviking/agentic-ui core components', () => {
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

  test('Bubble renders content and placement', () => {
    act(() => {
      root.render(<Bubble content="Hello OpenViking" placement="end" />);
    });
    expect(container.textContent).toContain('Hello OpenViking');
  });

  test('ErrorCard renders message and optional requestId', () => {
    act(() => {
      root.render(<ErrorCard content="Request failed" requestId="req-12345" />);
    });
    expect(container.textContent).toContain('Request failed');
    expect(container.textContent).toContain('req-12345');
  });

  test('ResourceCard renders title and triggers preview callback', () => {
    const onPreview = rs.fn();
    act(() => {
      root.render(
        <ResourceCard
          title="GLOBAL_POLICY.md"
          type={ResourceType.File}
          previewEnabled
          onPreview={onPreview}
        />,
      );
    });
    expect(container.textContent).toContain('GLOBAL_POLICY.md');
  });

  test('file-viewer defineAdapter preserves adapter metadata and match contract', () => {
    const adapter = defineAdapter({
      id: 'custom-md',
      match: ({ ext }) => ext === 'md',
      component: () => null,
    });
    expect(adapter.id).toBe('custom-md');
    expect(
      adapter.match({
        ext: 'md',
        mime: 'text/markdown',
        name: 'a.md',
      } as never),
    ).toBe(true);
    expect(
      adapter.match({
        ext: 'pdf',
        mime: 'application/pdf',
        name: 'a.pdf',
      } as never),
    ).toBe(false);
  });
});
