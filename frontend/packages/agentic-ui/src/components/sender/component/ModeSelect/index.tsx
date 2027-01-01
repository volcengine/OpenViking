/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import { type ReactNode, useMemo } from "react";

// import { VisionModelAbility } from "@exp-center/vision/types";
import { Link, Select } from "@arco-design/web-react";
import { ReactComponent as IconCheck } from "../../../../assets/richText/Check.svg";
import cx from "clsx";

import { ReactComponent as IconDown } from "../../../../assets/richText/down.svg";

import SelectConfig from "./SelectConfig";
import type { ModeSelectProps } from "./interface";
import { useControllableValue } from "ahooks";
import { useT } from "../../../../i18n";

const ModeSelect = (props: ModeSelectProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const t = useT("modeSelect");
  const { options, docUrl, title } = props;
  const resolvedTitle = title ?? t("title");
  const [currentMode, setCurrentMode] = useControllableValue(props);

  const currentOption = useMemo(
    () => options?.find((option) => option.value === currentMode),
    [currentMode, options],
  );

  return (
    <div className={`${prefixCls}-mode-select--mode-selector-container`}>
      <SelectConfig
        value={currentMode}
        onChange={setCurrentMode}
        triggerProps={{
          autoAlignPopupWidth: false,
          position: "bl",
        }}
        className={`${prefixCls}-mode-select--mode-selector`}
        dropdownMenuClassName={`${prefixCls}-mode-select--dropdown-menu`}
        renderFormat={() => {
          if (!currentOption) {
            return null;
          }
          return (
            <div className={`${prefixCls}-mode-select--trigger-value`}>
              {currentOption.icon ? (
                <span className={`${prefixCls}-mode-select--option-icon`}>
                  {currentOption.icon}
                </span>
              ) : null}
              <span className={`${prefixCls}-triggerLabel`}>
                {currentOption.label}
              </span>
              <span className={`${prefixCls}-mode-select--subffix-svg`}>
                <IconDown />
              </span>
            </div>
          );
        }}
        dropdownRender={(menu: ReactNode) => (
          <div className={`${prefixCls}-mode-select--dropdown-container`}>
            <div className={`${prefixCls}-mode-select--dropdown-header`}>
              <div className={`${prefixCls}-mode-select--dropdown-title`}>
                {resolvedTitle}
              </div>
              {Boolean(docUrl) && (
                <Link
                  className={cx(`${prefixCls}-mode-select--guide-link`)}
                  href={docUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="12"
                    height="12"
                    viewBox="0 0 12 12"
                    fill="none"
                    className={`${prefixCls}-mode-select--guide-icon`}
                  >
                    <path
                      d="M6.99988 1.13477V3.20004C6.99988 3.48006 6.99988 3.62007 7.05437 3.72703C7.10231 3.82111 7.1788 3.8976 7.27288 3.94554C7.37984 4.00004 7.51985 4.00004 7.79988 4.00004H9.86515M6.99988 8.5H3.99988M7.99988 6.5H3.99988M9.99988 4.99411V8.6C9.99988 9.44008 9.99988 9.86012 9.83639 10.181C9.69258 10.4632 9.46311 10.6927 9.18086 10.8365C8.86 11 8.43996 11 7.59988 11H4.39988C3.5598 11 3.13976 11 2.81889 10.8365C2.53665 10.6927 2.30718 10.4632 2.16337 10.181C1.99988 9.86012 1.99988 9.44008 1.99988 8.6V3.4C1.99988 2.55992 1.99988 2.13988 2.16337 1.81901C2.30718 1.53677 2.53665 1.3073 2.81889 1.16349C3.13976 1 3.5598 1 4.39988 1H6.00577C6.37265 1 6.55609 1 6.72873 1.04145C6.88178 1.07819 7.0281 1.1388 7.16231 1.22104C7.31368 1.3138 7.44339 1.44352 7.70282 1.70294L9.29693 3.29706C9.55636 3.55648 9.68608 3.6862 9.77884 3.83757C9.86108 3.97178 9.92169 4.1181 9.95843 4.27115C9.99988 4.44378 9.99988 4.62723 9.99988 4.99411Z"
                      stroke="currentColor"
                      strokeWidth="1.05"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <span>{t("docLinkLabel")}</span>
                </Link>
              )}
            </div>
            {menu}
          </div>
        )}
        suffixIcon={<IconDown />}
      >
        {options?.map((option) => (
          <Select.Option key={option.value} value={option.value}>
            <div className={`${prefixCls}-mode-select--option-row`}>
              <div className={`${prefixCls}-mode-select--option-left`}>
                {option.icon ? (
                  <span className={`${prefixCls}-mode-select--option-icon`}>
                    {option.icon}
                  </span>
                ) : null}
                <span className={`${prefixCls}-mode-select--option-label`}>
                  {option.label}
                </span>
              </div>
              <IconCheck className={`${prefixCls}-mode-select--check-icon`} />
            </div>
          </Select.Option>
        ))}
      </SelectConfig>
    </div>
  );
};

export default ModeSelect;
