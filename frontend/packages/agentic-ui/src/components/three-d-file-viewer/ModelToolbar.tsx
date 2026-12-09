/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useConfig } from "../config-provider";
import { Button, Tooltip } from "@arco-design/web-react";

interface Props {
  locale: "zh-CN" | "en-US";
  disabled: boolean;
  disabledReason?: string;
  autoRotate: boolean;
  rotateDisabled: boolean;
  wireframe: boolean;
  grid: boolean;
  axes: boolean;
  onFit: () => void;
  onRotate: () => void;
  onWireframe: () => void;
  onGrid: () => void;
  onAxes: () => void;
}

export const ModelToolbar = (props: Props) => {
  const prefixCls = useConfig().getPrefixCls("3d-viewer");
  const english = props.locale === "en-US";
  const actions = [
    {
      label: english ? "Fit view" : "适配视图",
      pressed: undefined,
      action: props.onFit,
    },
    {
      label: english ? "Auto rotate" : "自动旋转",
      pressed: props.autoRotate,
      action: props.onRotate,
      disabled: props.rotateDisabled,
    },
    {
      label: english ? "Wireframe" : "线框",
      pressed: props.wireframe,
      action: props.onWireframe,
    },
    {
      label: english ? "Grid" : "网格",
      pressed: props.grid,
      action: props.onGrid,
    },
    {
      label: english ? "Axes" : "坐标轴",
      pressed: props.axes,
      action: props.onAxes,
    },
  ];
  return (
    <div
      className={`${prefixCls}__toolbar`}
      role="group"
      aria-label={english ? "3D view controls" : "3D 视图工具"}
    >
      {actions.map((action) => {
        const disabled = props.disabled || Boolean(action.disabled);
        const reason = props.disabled
          ? (props.disabledReason ??
            (english
              ? "The model is loading. Wait for it to finish."
              : "模型正在加载，请加载完成后再操作。"))
          : action.disabled
            ? english
              ? "Auto rotate is controlled by this page. Contact the page provider to change it."
              : "自动旋转由页面控制，请联系页面提供方调整。"
            : undefined;
        return (
          <Tooltip key={action.label} content={reason} disabled={!disabled}>
            <span className={`${prefixCls}__toolbar-item`}>
              <Button
                size="small"
                type={action.pressed ? "primary" : "secondary"}
                aria-pressed={action.pressed}
                disabled={disabled}
                onClick={action.action}
              >
                {action.label}
              </Button>
            </span>
          </Tooltip>
        );
      })}
    </div>
  );
};
