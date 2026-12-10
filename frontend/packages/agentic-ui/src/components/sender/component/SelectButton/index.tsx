/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import { Popover } from "@arco-design/web-react";
import cn from "clsx";
import { useControllableValue } from "ahooks";
import { ReactComponent as IconDown } from "../../../../assets/richText/down.svg";

import type { ArkSelectButtonOption, ArkSelectButtonProps } from "./interface";

import { ReactComponent as ChatDeepThinkingIcon } from "../../../../assets/richText/ChatDeepThinking.svg";
import { ReactComponent as CheckIcon } from "../../../../assets/richText/Check.svg";
import { ToggleButton } from "../ToggleButton";

const SelectButton = (props: ArkSelectButtonProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { options, isActive, buttonIcon, buttonLabel } = props;
  const [value, setValue] = useControllableValue(props);

  function handleOptionSelect(option: ArkSelectButtonOption) {
    setValue(option.value);
  }

  const selectedOption = options.find((option) => option.value === value);

  function renderButtonLabel() {
    if (typeof buttonLabel === "function") {
      return buttonLabel(selectedOption);
    }
    return buttonLabel;
  }

  return (
    <Popover
      className={`${prefixCls}-select-button--popover-content`}
      content={
        <div className={`${prefixCls}-component-select-button-index-1`}>
          {options?.map((option) => {
            const isSelected = value === option.value;

            return (
              <div
                className={cn(
                  `${prefixCls}-component-select-button-index-2`,
                  `${prefixCls}-select-button--option`,
                  {
                    [`${prefixCls}-select-button--selected`]: isSelected,
                  },
                )}
                key={option.value}
                onClick={() => handleOptionSelect(option)}
              >
                <div className={`${prefixCls}-component-select-button-index-3`}>
                  <div
                    className={cn(
                      `${prefixCls}-component-select-button-index-4`,
                      {
                        [`${prefixCls}-component-select-button-index-5`]:
                          isSelected,
                      },
                    )}
                  >
                    {option.label}
                  </div>
                  <div
                    className={cn(
                      `${prefixCls}-component-select-button-index-6`,
                      {
                        [`${prefixCls}-component-select-button-index-7`]:
                          isSelected,
                      },
                    )}
                  >
                    {option.description}
                  </div>
                </div>
                {isSelected && (
                  <CheckIcon
                    className={`${prefixCls}-component-select-button-index-8`}
                  />
                )}
              </div>
            );
          })}
        </div>
      }
      position="bottom"
    >
      <div>
        <ToggleButton
          active={isActive ?? false}
          className={cn(
            `${prefixCls}-component-select-button-index-9`,
            {
              [`${prefixCls}-component-select-button-index-10`]: isActive,
            },
            `${prefixCls}-select-button--select-button`,
          )}
        >
          {buttonIcon || (
            <ChatDeepThinkingIcon
              className={agenticConfig.getPrefixCls(
                "sender-component-select-button-index-appearance-1",
              )}
            />
          )}
          <span>{renderButtonLabel()}</span>
          <IconDown className={`${prefixCls}-select-button--arrow-icon`} />
        </ToggleButton>
      </div>
    </Popover>
  );
};

export default SelectButton;
