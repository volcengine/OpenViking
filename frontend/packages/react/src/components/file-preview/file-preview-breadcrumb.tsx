import { Fragment, useContext, useLayoutEffect, useRef, useState } from 'react';

import {
  BreadcrumbContinuity,
  type BreadcrumbLayout,
  type BreadcrumbSnapshot,
} from './file-preview-breadcrumb-continuity.js';
import {
  isHiddenBreadcrumbLevel,
  measureBreadcrumbLayout,
} from './file-preview-breadcrumb-layout.js';
import { FilePreviewBreadcrumbMenu } from './file-preview-breadcrumb-menu.js';
import type { FilePreviewHeaderSlots } from './types.js';
import type { PathSegment } from './file-preview-path.js';
import { pathSegmentLabel } from './file-preview-path.js';

export interface FilePreviewBreadcrumbProps {
  hiddenPathLabel: string;
  hiddenPathMenu?: FilePreviewHeaderSlots['hiddenPathMenu'];
  segments: readonly PathSegment[];
  title: string;
  hidden?: boolean;
  sibling?: BreadcrumbSnapshot;
  canOpen: boolean;
  disabled: boolean;
  onOpen: (uri: string) => void;
}

/**
 * 面包屑可用的宽度：父行宽度减去行内其他兄弟元素（复制按钮、插槽等）占的
 * 宽度与间距。
 *
 * 不能用面包屑自身的 `clientWidth`：它随折叠结果变化，收起后变窄，下一轮
 * 测量就会认为空间更不够，从此再也放不回来。父行宽度只由外部布局决定。
 *
 * The width available to the breadcrumb: the parent row's width minus the space
 * its siblings (copy button, slots) and the gaps take.
 *
 * The breadcrumb's own `clientWidth` cannot be used here: it shrinks as levels
 * collapse, so the next measurement would see even less room and never restore
 * them. The parent row's width is decided by the surrounding layout alone.
 */
function measureAvailable(root: HTMLElement) {
  const row = root.parentElement;
  if (!row) return root.clientWidth;

  const style = window.getComputedStyle(row);
  const gap = Number.parseFloat(style.columnGap) || 0;
  const siblings = Array.from(row.children).filter(
    (child): child is HTMLElement =>
      child !== root && child instanceof HTMLElement,
  );
  const siblingWidth = siblings.reduce(
    (sum, child) => sum + child.getBoundingClientRect().width,
    0,
  );
  const siblingGaps = gap * siblings.length;

  return Math.max(0, row.clientWidth - siblingWidth - siblingGaps);
}

/**
 * 路径面包屑：祖先逐段可点，放不下时按「保两端、缩中间」折叠。
 *
 * 折叠顺序与内部版一致：先保留首段与末段，从紧邻首段的那一级开始逐级收进
 * 「…」；中间全部收起后仍放不下，才连首段一起收起，只留末段。
 *
 * Path breadcrumb: every ancestor is clickable, and overflow collapses by keeping
 * both ends and shrinking the middle. The first level and the trailing name stay
 * as long as possible; ancestors are folded into a "…" menu starting next to the
 * first level, and only when even that does not fit is the first level dropped
 * too, leaving the trailing name alone.
 */
export function FilePreviewBreadcrumb({
  hiddenPathLabel,
  hiddenPathMenu: HiddenPathMenu = FilePreviewBreadcrumbMenu,
  segments,
  title,
  hidden,
  sibling,
  canOpen,
  disabled,
  onOpen,
}: FilePreviewBreadcrumbProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const continuity = useContext(BreadcrumbContinuity);
  const [layout, setLayout] = useState<BreadcrumbLayout>(
    () =>
      sibling?.layout ?? {
        hiddenCount: 0,
        rootHidden: false,
        overflowing: false,
      },
  );
  const { rootHidden, overflowing } = layout;
  const parent = segments.at(-1)?.uri;
  const signature = JSON.stringify(segments.map((segment) => segment.uri));

  // useLayoutEffect 必要性：折叠几级取决于容器宽度与各段自然宽度，二者都只有
  // DOM 提交后才可测量，且会随外部布局和字体加载变化，无法在渲染或点击事件里
  // 算出。容器或测量行尺寸变化时重新测量，卸载时 disconnect。
  useLayoutEffect(() => {
    const root = rootRef.current;
    const measure = measureRef.current;
    if (!root || !measure || hidden) return;

    const run = () => {
      const ancestors = Array.from(measure.children)
        .slice(0, -1)
        .map((child) => {
          const [label, separator] = Array.from(child.children);
          return {
            label: label?.getBoundingClientRect().width ?? 0,
            separator: separator?.getBoundingClientRect().width ?? 0,
          };
        });
      const titleWidth =
        measure.lastElementChild?.getBoundingClientRect().width ?? 0;
      // 可用宽度取自父行，而不是面包屑自身：面包屑的宽度随折叠结果变化，
      // 拿它当基准会形成自反馈——收起后自身变窄，下一轮就认为空间更不够，
      // 于是永远收不回来。父行宽度由外部布局决定，与折叠状态无关。
      const available = measureAvailable(root);
      const headerWidth =
        root.parentElement?.parentElement?.clientWidth ?? available;
      const commit = (next: BreadcrumbLayout) => {
        setLayout((current) =>
          next.hiddenCount === current.hiddenCount &&
          next.rootHidden === current.rootHidden &&
          next.overflowing === current.overflowing
            ? current
            : next,
        );
        if (continuity && parent)
          continuity.current = { parent, title, headerWidth, layout: next };
      };
      commit(
        measureBreadcrumbLayout(
          ancestors,
          titleWidth,
          available,
          headerWidth,
          sibling,
        ),
      );
    };

    run();
    const observer = new ResizeObserver(run);
    observer.observe(root);
    observer.observe(measure);
    // 父行决定可用宽度：面板拉宽、动作组增减都会改变它，必须一并观察，
    // 否则空间变大时不会重新测量，收起的层级再也放不回来。
    if (root.parentElement) {
      observer.observe(root.parentElement);
      for (const sibling of root.parentElement.children) {
        if (sibling !== root) observer.observe(sibling);
      }
    }
    return () => observer.disconnect();
  }, [continuity, hidden, parent, segments, sibling, title]);

  // 被收起的层级：首段保留时从第 2 段起算，首段也收起时从头算。
  const hiddenSegments = segments.filter((_, index) =>
    isHiddenBreadcrumbLevel(index, layout),
  );
  const menu = hiddenSegments.length ? (
    <HiddenPathMenu
      key={signature}
      label={hiddenPathLabel}
      items={hiddenSegments.map((segment) => ({
        uri: segment.uri,
        label: pathSegmentLabel(segment),
      }))}
      disabled={disabled}
      onOpen={canOpen ? onOpen : undefined}
    />
  ) : null;

  return (
    <div
      className={[
        'ov-file-preview__breadcrumb',
        overflowing ? 'ov-file-preview__breadcrumb--overflowing' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      ref={rootRef}
    >
      <div
        className="ov-file-preview__breadcrumb-measure-clip"
        aria-hidden="true"
      >
        <div className="ov-file-preview__breadcrumb-measure" ref={measureRef}>
          {segments.map((segment) => (
            <span
              key={segment.uri}
              className="ov-file-preview__breadcrumb-part"
            >
              <span>{pathSegmentLabel(segment)}</span>
              <span className="ov-file-preview__breadcrumb-separator">/</span>
            </span>
          ))}
          <span className="ov-file-preview__breadcrumb-measure-title">
            {title}
          </span>
        </div>
      </div>
      {rootHidden && menu ? (
        <span className="ov-file-preview__breadcrumb-part">
          {menu}
          <span className="ov-file-preview__breadcrumb-separator">/</span>
        </span>
      ) : null}
      {segments.map((segment, index) => {
        if (hiddenSegments.includes(segment)) return null;
        return (
          <Fragment key={segment.uri}>
            <span className="ov-file-preview__breadcrumb-part">
              <button
                type="button"
                className="ov-file-preview__breadcrumb-link"
                disabled={!canOpen || disabled}
                title={segment.uri}
                onClick={() => onOpen(segment.uri)}
              >
                {pathSegmentLabel(segment)}
              </button>
              <span className="ov-file-preview__breadcrumb-separator">/</span>
            </span>
            {index === 0 && !rootHidden && menu ? (
              <span className="ov-file-preview__breadcrumb-part">
                {menu}
                <span className="ov-file-preview__breadcrumb-separator">/</span>
              </span>
            ) : null}
          </Fragment>
        );
      })}
      <span
        key={title}
        className={
          sibling
            ? 'ov-file-preview__breadcrumb-current ov-file-preview__breadcrumb-current--sibling'
            : 'ov-file-preview__breadcrumb-current'
        }
        aria-current="page"
        title={title}
      >
        {title}
      </span>
    </div>
  );
}
