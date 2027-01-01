/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { ReactNode } from "react";
import { Fragment, useMemo, useState } from "react";

import { Form, type FormItemProps, Popover } from "@arco-design/web-react";
import classNames from "clsx";
import { get, isNil } from "lodash-es";

import RadioGroupConfig, {
  type RadioGroupConfigProps,
} from "./RadioGroupConfig";
import SliderConfig, { type SliderConfigProps } from "./SliderConfig";
import InlineDivider from "./InlineDivider";
import type { MultiConfigRenderContext, ParamsConfigProps } from "./interface";
import RatioConfig, { type RatioConfigProps } from "./Ratio";
import { useControllableValue, useDeepCompareEffect } from "ahooks";

const ParamsConfig = (props: ParamsConfigProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const {
    className,
    contentWrapperClassName,
    disabled,
    disabledReason,
    popoverProps,
    items,
  } = props;
  const [value, setValue] = useControllableValue(props, {
    defaultValue: {},
  });
  const [form] = Form.useForm();

  useDeepCompareEffect(() => {
    form.setFieldsValue(value);
  }, [form, value]);

  const [open, setOpen] = useState(false);

  const ctx = useMemo<MultiConfigRenderContext>(
    () => ({
      isPanelOpen: open,
      closePanel: () => setOpen(false),
      disabled: Boolean(disabled),
    }),
    [open, disabled],
  );

  const panelNode = useMemo(() => {
    if (!items?.length) {
      return null;
    }

    const visibleItems = items.filter(
      (it) => it.visible !== false && it.showInPanel !== false,
    );
    if (!visibleItems.length) {
      return null;
    }

    return (
      <div
        className={classNames(
          `${prefixCls}-component-params-config-index-1`,
          contentWrapperClassName,
        )}
      >
        {visibleItems.map((item, index) => {
          const key = item.key ?? `${item.type}_${index}`;

          const formItemProps: FormItemProps = {
            layout: "vertical",
            className: agenticConfig.getPrefixCls(
              "sender-params-config-form-item",
            ),
            label: item.label,
            field: item.field,
            ...item.formItemProps,
          };

          let child: ReactNode | ((values: any) => ReactNode) = null;

          switch (item.type) {
            case "ratio":
              child = (
                <RatioConfig {...(item.componentProps as RatioConfigProps)} />
              );
              break;
            case "radio": {
              const { disabled: radioDisabled, ...restRadioProps } =
                (item.componentProps as RadioGroupConfigProps) ?? {};
              const mergedDisabled = Boolean(disabled || radioDisabled);
              child = (
                <RadioGroupConfig
                  className={`${prefixCls}-radioGroup`}
                  isFullBgc
                  disabled={mergedDisabled}
                  {...restRadioProps}
                />
              );
              break;
            }
            case "slider": {
              const { disabled: sliderDisabled, ...restSliderProps } =
                (item.componentProps as SliderConfigProps) ?? {};
              const mergedDisabled = Boolean(disabled || sliderDisabled);
              child = (
                <SliderConfig disabled={mergedDisabled} {...restSliderProps} />
              );
              break;
            }
            default:
              child = (values: any) =>
                item.render?.(values, { ctx, item, index });
              break;
          }

          return (
            <Form.Item key={key} {...formItemProps}>
              {child}
            </Form.Item>
          );
        })}
      </div>
    );
  }, [items, contentWrapperClassName, ctx, disabled, agenticConfig, prefixCls]);

  const triggerNode = useMemo(() => {
    if (!items?.length) {
      return null;
    }

    const visibleItems = items.filter(
      (it) => it.visible !== false && it.showInTrigger !== false,
    );
    if (!visibleItems.length) {
      return null;
    }

    return (
      <Form.Item shouldUpdate noStyle>
        {(values: any) => {
          const segments = visibleItems
            .map((item, index) => {
              const value = get(values, item.field ?? "");
              let node: ReactNode = null;
              if (item.triggerRender) {
                node = item.triggerRender(value, { ctx, item, index });
              } else if (!isNil(value)) {
                const key = item.key ?? `${item.type}_${index}`;
                node = <span key={key}>{String(value)}</span>;
              }
              return {
                node,
                divider: item.divider !== false,
              };
            })
            .filter((s) => Boolean(s.node));

          if (!segments.length) {
            return null;
          }

          return (
            <div className={`${prefixCls}-params-config--default-trigger`}>
              <div className={`${prefixCls}-params-config--default-summary`}>
                {segments.map((seg, index) => (
                  <Fragment key={index}>
                    {index === 0 || !seg.divider ? null : (
                      <InlineDivider size={6} />
                    )}
                    <div
                      className={`${prefixCls}-component-params-config-index-2`}
                    >
                      {seg.node}
                    </div>
                  </Fragment>
                ))}
              </div>
            </div>
          );
        }}
      </Form.Item>
    );
  }, [items, ctx, prefixCls]);

  const triggerWrapper = (
    <Popover content={disabledReason} disabled={!disabled}>
      <div
        className={classNames(
          `${prefixCls}-params-config--trigger-wrapper`,
          className,
          {
            [`${prefixCls}-params-config--disabled`]: Boolean(disabled),
          },
        )}
      >
        {triggerNode}
      </div>
    </Popover>
  );

  function onFormChange(
    _value: Record<string, any>,
    fields: Record<string, any>,
  ) {
    setValue(fields);
  }

  return (
    <Form form={form} onValuesChange={onFormChange} wrapper="div">
      <Popover
        className={`${prefixCls}-params-config--popover-content-wrapper`}
        popupVisible={open}
        onVisibleChange={(visible) => {
          if (disabled) {
            setOpen(false);
            return;
          }
          setOpen(visible);
        }}
        disabled={disabled}
        trigger="click"
        position="bl"
        triggerProps={{
          showArrow: false,
          popupAlign: {
            top: 4,
            right: 4,
            bottom: 4,
            left: 4,
          },
        }}
        content={panelNode}
        {...popoverProps}
      >
        {triggerWrapper}
      </Popover>
    </Form>
  );
};

const FinalParamsConfig = Object.assign(ParamsConfig, {
  RatioConfig,
  RadioGroupConfig,
  SliderConfig,
});

export default FinalParamsConfig;
