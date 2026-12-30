import {
  VikingBotConfirmation,
  act,
  assert,
  h,
  mount,
  test,
} from './viking-bot-confirmation-fixture.mjs';

test('collapsed confirmation values show a hover tooltip and hover state only while truncated', async () => {
  const originalGetBoundingClientRect =
    HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function () {
    const rect = (width, height) => ({
      x: 0,
      y: 0,
      width,
      height,
      top: 0,
      right: width,
      bottom: height,
      left: 0,
      toJSON: () => ({}),
    });
    if (this.matches('[data-measure]')) {
      const width = (this.dataset.text ?? '').length * 8;
      return rect(width, 20);
    }
    if (this.matches('.ov-middle-ellipsis-path')) {
      return rect(120, 20);
    }
    return rect(240, 40);
  };

  const cases = [
    {
      label: 'Source',
      value: 'viking://resources/aaaaaaaa/bbbbbbbbbbbbbbbb/report%20final.md',
      shown: ['viking://resources/…/report final.md'],
      availableWidth: 300,
      collapsed: true,
    },
    {
      label: 'Skill',
      value: 'viking://skills/aaaaaaaa/bbbbbbbbbbbbbbbb/cccccccccccccccc',
      shown: ['viking://skills/…/cccccccccccccccc'],
      availableWidth: 280,
      collapsed: true,
    },
    {
      label: 'Output',
      value: 'viking://resources/aaaaaaaa/bbbbbbbbbbbbbbbb/cccccccccccccccc/',
      shown: ['viking://resources/…/cccccccccccccccc/'],
      availableWidth: 310,
      collapsed: true,
    },
    {
      label: 'Output with room to keep all but the penultimate level',
      value: 'viking://resources/alpha/bravo/charlie/final.md',
      shown: ['viking://resources/alpha/bravo/…/final.md'],
      availableWidth: 340,
      collapsed: true,
    },
    {
      label: 'Output with room to keep only the earlier middle level',
      value: 'viking://resources/alpha/bravo/charlie/final.md',
      shown: ['viking://resources/alpha/…/final.md'],
      availableWidth: 290,
      collapsed: true,
    },
    {
      label: 'Output with a root and one directory',
      value: 'viking://resources/embedding小模型调研_wiki',
      shown: ['viking://…/embedding小模型调研_wiki'],
      availableWidth: 260,
      collapsed: true,
    },
    {
      label: 'Output with a root that also needs to collapse',
      value: 'viking://resources/aaaaaaaa/bbbbbbbbbbbbbbbb/cccccccccccccccc/',
      shown: ['viking://…/cccccccccccccccc/'],
      availableWidth: 240,
      collapsed: true,
    },
    {
      label: 'Short source',
      value: 'viking://resources/short',
      shown: ['viking://resources/short'],
      availableWidth: 500,
      collapsed: false,
    },
    {
      label: 'Output with one directory and no middle segment',
      value: 'viking://embedding小模型调研_wiki',
      shown: ['viking://embedding小模型调研_wiki'],
      availableWidth: 80,
      collapsed: false,
      cssEllipsis: true,
    },
    {
      label: 'Output with enough room for the full path',
      value: 'viking://resources/embedding小模型调研_wiki',
      shown: ['viking://resources/embedding小模型调研_wiki'],
      availableWidth: 320,
      collapsed: false,
    },
  ];

  try {
    for (const item of cases) {
      const view = await mount(
        h(VikingBotConfirmation, {
          rows: [{ label: item.label, value: item.value }],
          onConfirm: () => undefined,
        }),
      );
      try {
        const row = [
          ...view.container.querySelectorAll(
            '.ov-viking-bot__confirmation-values > div',
          ),
        ].find((node) => node.querySelector('dt')?.textContent === item.label);
        const value = row.querySelector('dd');
        Object.defineProperty(value, 'clientWidth', {
          configurable: true,
          get: () => item.availableWidth,
        });
        if (item.cssEllipsis) {
          const full = value.querySelector('.ov-middle-ellipsis-path__full');
          Object.defineProperties(full, {
            clientWidth: { value: item.availableWidth },
            scrollWidth: { value: item.value.length * 8 },
          });
        }
        await act(async () => {
          window.dispatchEvent(new window.Event('resize'));
        });

        const paths = [...value.querySelectorAll('.ov-middle-ellipsis-path')];
        assert.deepEqual(
          paths.map((path) => path.textContent),
          item.shown,
        );
        const [path] = paths;
        const truncated = item.collapsed || Boolean(item.cssEllipsis);
        assert.equal(path.hasAttribute('data-truncated'), truncated);
        assert.equal(path.tabIndex, truncated ? 0 : -1);
        assert.equal(
          Boolean(path.querySelector('.ov-middle-ellipsis-path__ellipsis')),
          item.collapsed,
        );
        assert.equal(
          Boolean(path.querySelector('.ov-middle-ellipsis-path__full')),
          !item.collapsed,
        );
        await act(async () => {
          path.dispatchEvent(
            new window.MouseEvent('mouseover', { bubbles: true }),
          );
          await new Promise((resolve) => setTimeout(resolve, 10));
        });

        const tooltip = document.querySelector('[role="tooltip"]');
        if (truncated) {
          assert.equal(tooltip?.textContent, item.value);
        } else {
          assert.equal(Boolean(tooltip), false);
        }
      } finally {
        await view.unmount();
      }
    }
  } finally {
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
  }
});
