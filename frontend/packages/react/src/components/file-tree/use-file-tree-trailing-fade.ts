import { useEffect, type RefObject } from 'react';

const OVERLAP_ATTRIBUTE = 'data-overlapping-label';
const TRAILING_WIDTH_PROPERTY = '--ov-ui-file-tree-trailing-width';
const TRAILING_SELECTOR = ':scope > .ov-file-tree__trailing';
const TOGGLE_SELECTOR = ':scope > .ov-file-tree__toggle';
const LABEL_SELECTOR = '.ov-file-tree__label';
const MIN_OVERSCAN_PX = 160;

interface RowMeasurement {
  slot: HTMLElement;
  toggle: HTMLButtonElement | null;
  overlaps: boolean;
  width: string | null;
}

function isHiddenRect(rect: DOMRect) {
  return rect.height === 0 && rect.top === 0 && rect.bottom === 0;
}

/**
 * 在按垂直顺序单调排列的行集合中，用二分查找定位首条落入视口缓冲区的行。
 * 若二分命中零尺寸隐藏行，则回退线性扫描以保证单调性不破坏结果。
 */
function findVisibleRowRange(
  rows: HTMLCollection,
  topBound: number,
  bottomBound: number,
): [number, number] {
  const count = rows.length;
  if (count === 0) return [0, -1];

  let low = 0;
  let high = count - 1;
  let firstVisible = count;
  let sawHidden = false;

  while (low <= high) {
    const mid = (low + high) >> 1;
    const rect = rows[mid].getBoundingClientRect();
    if (isHiddenRect(rect)) {
      sawHidden = true;
      break;
    }
    if (rect.bottom >= topBound) {
      firstVisible = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }

  if (sawHidden) {
    return [0, count - 1];
  }

  if (firstVisible >= count) {
    return [0, -1];
  }

  let lastVisible = firstVisible;
  for (let index = firstVisible + 1; index < count; index++) {
    const rect = rows[index].getBoundingClientRect();
    if (isHiddenRect(rect)) continue;
    if (rect.top > bottomBound) break;
    lastVisible = index;
  }

  return [firstVisible, lastVisible];
}

function measureRow(row: Element): RowMeasurement | null {
  const slot = row.querySelector<HTMLElement>(TRAILING_SELECTOR);
  if (!slot) return null;
  const toggle = row.querySelector<HTMLButtonElement>(TOGGLE_SELECTOR);
  // 空行尾插槽在 CSS 中已隐藏，免去 getBoundingClientRect 几何读取；同时清掉可能残留的旧状态。
  if (slot.childNodes.length === 0) {
    return { slot, toggle, overlaps: false, width: null };
  }
  const label = row.querySelector(LABEL_SELECTOR);
  const trailing = slot.getBoundingClientRect();
  const name = label?.getBoundingClientRect();
  const overlaps =
    trailing.width > 0 &&
    name !== undefined &&
    name.left < trailing.right - 0.5 &&
    name.right > trailing.left + 0.5;
  return { slot, toggle, overlaps, width: `${trailing.width}px` };
}

export function useFileTreeTrailingFade(
  bodyRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
) {
  // 元素间的遮挡随实际滚动、尺寸和异步行内容变化，无法由 React 状态推导，必须使用 useEffect 绑定浏览器观察器。
  // Observe the scrollport and row DOM because overlap depends on measured geometry.
  useEffect(() => {
    const body = bodyRef.current;
    const view = body?.ownerDocument.defaultView;
    if (!enabled || !body || !view) return;

    let frame = 0;

    const update = () => {
      frame = 0;
      const rowsContainer = body.querySelector('.ov-file-tree__rows');
      if (!rowsContainer) return;

      const rows = rowsContainer.children;
      if (rows.length === 0) return;

      const bodyRect = body.getBoundingClientRect();
      let start = 0;
      let end = rows.length - 1;

      if (bodyRect.height === 0) {
        // 隐藏 Tab（display: none）下不做全树测量；无布局测试环境则退化全量遍历以兼容单测 mock。
        if (view.getComputedStyle(body).display === 'none') return;
      } else {
        const overscan = Math.max(
          MIN_OVERSCAN_PX,
          Math.round(bodyRect.height * 0.5),
        );
        [start, end] = findVisibleRowRange(
          rows,
          bodyRect.top - overscan,
          bodyRect.bottom + overscan,
        );
      }

      if (end < start) return;

      // Batch layout reads before writing any attributes or CSS variables.
      const measurements: RowMeasurement[] = [];
      let defaultWidth = '';
      for (let index = start; index <= end; index++) {
        const measurement = measureRow(rows[index]);
        if (!measurement) continue;
        measurements.push(measurement);
        if (!defaultWidth && measurement.width) {
          defaultWidth = measurement.width;
        }
      }

      // 将共用的行尾宽度写入容器变量供各行继承，避免垂直滚动时逐行写入 style 引发整树重排。
      if (
        defaultWidth &&
        body.style.getPropertyValue(TRAILING_WIDTH_PROPERTY) !== defaultWidth
      ) {
        body.style.setProperty(TRAILING_WIDTH_PROPERTY, defaultWidth);
      } else if (
        !defaultWidth &&
        body.style.getPropertyValue(TRAILING_WIDTH_PROPERTY)
      ) {
        body.style.removeProperty(TRAILING_WIDTH_PROPERTY);
      }

      for (const { slot, toggle, overlaps, width } of measurements) {
        if (slot.hasAttribute(OVERLAP_ATTRIBUTE) !== overlaps) {
          slot.toggleAttribute(OVERLAP_ATTRIBUTE, overlaps);
        }
        if (!toggle) continue;
        const override = width && width !== defaultWidth ? width : '';
        if (
          toggle.style.getPropertyValue(TRAILING_WIDTH_PROPERTY) !== override
        ) {
          if (override) {
            toggle.style.setProperty(TRAILING_WIDTH_PROPERTY, override);
          } else {
            toggle.style.removeProperty(TRAILING_WIDTH_PROPERTY);
          }
        }
      }
    };

    const schedule = () => {
      if (!frame) frame = view.requestAnimationFrame(update);
    };

    const resize = view.ResizeObserver && new view.ResizeObserver(schedule);
    const mutation = new view.MutationObserver(schedule);
    const fonts = body.ownerDocument.fonts;
    resize?.observe(body);
    mutation.observe(body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    body.addEventListener('scroll', schedule, { passive: true });
    fonts?.addEventListener('loadingdone', schedule);
    schedule();

    return () => {
      view.cancelAnimationFrame(frame);
      resize?.disconnect();
      mutation.disconnect();
      body.removeEventListener('scroll', schedule);
      fonts?.removeEventListener('loadingdone', schedule);
      body.style.removeProperty(TRAILING_WIDTH_PROPERTY);
      body
        .querySelectorAll(`[${OVERLAP_ATTRIBUTE}]`)
        .forEach((slot) => slot.removeAttribute(OVERLAP_ATTRIBUTE));
      body
        .querySelectorAll<HTMLButtonElement>('.ov-file-tree__toggle')
        .forEach((toggle) =>
          toggle.style.removeProperty(TRAILING_WIDTH_PROPERTY),
        );
    };
  }, [bodyRef, enabled]);
}
