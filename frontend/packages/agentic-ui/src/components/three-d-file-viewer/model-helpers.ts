/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  AxesHelper,
  Box3,
  GridHelper,
  Group,
  Vector3,
  type Object3D,
} from "three";

/** 辅助线独立于模型，避免参与适配边界、面数统计和材质切换。 */
export const createModelHelpers = () => {
  const group = new Group();
  const grid = new GridHelper(1, 10);
  const axes = new AxesHelper(1);
  group.add(grid, axes);
  group.visible = false;
  const materials = Array.isArray(grid.material)
    ? grid.material
    : [grid.material];
  materials.forEach((material) => {
    material.transparent = true;
    material.opacity = 0.45;
    material.depthWrite = false;
  });
  return {
    group,
    update(object: Object3D | null, showGrid: boolean, showAxes: boolean) {
      const bounds = object ? new Box3().setFromObject(object) : new Box3();
      group.visible = !bounds.isEmpty();
      if (bounds.isEmpty()) return;
      const size = bounds.getSize(new Vector3());
      const center = bounds.getCenter(new Vector3());
      const extent = Math.max(size.x, size.z, 0.1) * 1.5;
      grid.position.set(center.x, bounds.min.y, center.z);
      grid.scale.setScalar(extent);
      grid.visible = showGrid;
      axes.position.copy(grid.position);
      // 水平轴延伸至网格边缘，竖轴至少越过模型顶部，避免短轴完全藏在实体内。
      axes.scale.setScalar(Math.max(extent / 2, size.y * 1.1, 0.1));
      axes.visible = showAxes;
    },
    dispose() {
      group.removeFromParent();
      grid.dispose();
      axes.dispose();
    },
  };
};
