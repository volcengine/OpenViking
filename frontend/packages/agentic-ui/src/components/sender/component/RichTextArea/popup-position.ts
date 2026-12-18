/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/** 将视口中的锚点坐标换算为编辑器弹层的绝对定位坐标。 */
export function positionEditorPopup(
  panel: HTMLElement,
  anchor: Pick<DOMRect, "left" | "top" | "bottom"> & { width?: number },
  gap: number,
  matchAnchorWidth = false,
) {
  const win = panel.ownerDocument.defaultView;
  if (!win) return;

  // 零点包含实际定位容器的边框、滚动和变换，也适用于挂在 body 上的弹层。
  panel.style.left = "0px";
  panel.style.top = "0px";
  let origin = panel.getBoundingClientRect();
  // offsetWidth/Height 会取整，不能用来区分小数尺寸和 CSS 缩放。
  const css = win.getComputedStyle(panel);
  const px = (value: string) => Number.parseFloat(value) || 0;
  const contentBox = css.boxSizing !== "border-box";
  const horizontalInsets = contentBox
    ? px(css.paddingLeft) +
      px(css.paddingRight) +
      px(css.borderLeftWidth) +
      px(css.borderRightWidth)
    : 0;
  const width = px(css.width) + horizontalInsets;
  const height =
    px(css.height) +
    (contentBox
      ? px(css.paddingTop) +
        px(css.paddingBottom) +
        px(css.borderTopWidth) +
        px(css.borderBottomWidth)
      : 0);
  const scaleX = width ? origin.width / width || 1 : 1;
  const scaleY = height ? origin.height / height || 1 : 1;
  if (matchAnchorWidth && anchor.width !== undefined) {
    panel.style.width = `${Math.max(0, anchor.width / scaleX - horizontalInsets)}px`;
    origin = panel.getBoundingClientRect();
  }
  const left = Math.max(
    4,
    Math.min(anchor.left, win.innerWidth - origin.width - 4),
  );
  const above = anchor.top - origin.height - gap;
  const top = above < 4 ? anchor.bottom + gap : above;

  panel.style.left = `${(left - origin.left) / scaleX}px`;
  panel.style.top = `${(top - origin.top) / scaleY}px`;
}
