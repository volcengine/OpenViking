/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import type { Dispatch, FC, RefObject, SetStateAction } from "react";

import type { MessageKey } from "../../shared";
import { ReactComponent as SearchIcon } from "../../assets/search-field.svg";
import { ReactComponent as UpIcon } from "../../assets/search-up.svg";
import { ReactComponent as DownIcon } from "../../assets/search-down.svg";
import { ReactComponent as CloseIcon } from "../../assets/search-close.svg";
import type { ViewerHandle, ViewerSearchState } from "../types";

interface Props {
  handle?: ViewerHandle["search"];
  inputRef: RefObject<HTMLInputElement | null>;
  onClose: () => void;
  query: string;
  setQuery: Dispatch<SetStateAction<string>>;
  state?: ViewerSearchState;
  t: (key: MessageKey) => string;
}

export const FileViewerSearchControls: FC<Props> = ({
  handle,
  inputRef,
  onClose,
  query,
  setQuery,
  state,
  t,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");
  const canNavigate = state?.status === "ready" && state.total > 0;

  return (
    <div className={`${prefixCls}__search-panel`} role="search">
      <SearchIcon
        aria-hidden="true"
        className={`${prefixCls}__search-field-icon`}
      />
      <input
        ref={inputRef}
        aria-label={t("toolbar.search")}
        className={`${prefixCls}__search-input`}
        placeholder={t("toolbar.search")}
        type="search"
        value={query}
        onChange={(event) => {
          const value = event.target.value;
          setQuery(value);
          if (value) handle?.query(value);
          else handle?.clear();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            if (event.shiftKey) handle?.prev();
            else handle?.next();
          }
        }}
      />
      {query && state?.status === "ready" && (
        <span className={`${prefixCls}__search-count`} aria-live="polite">
          {state.current}/{state.total}
        </span>
      )}
      <span className={`${prefixCls}__search-divider`} aria-hidden="true" />
      <button
        aria-label={t("toolbar.previous")}
        className={`${prefixCls}__search-nav`}
        disabled={!canNavigate}
        title={t("toolbar.previous")}
        type="button"
        onClick={() => handle?.prev()}
      >
        <UpIcon aria-hidden="true" className={`${prefixCls}__search-up-icon`} />
      </button>
      <button
        aria-label={t("toolbar.next")}
        className={`${prefixCls}__search-nav`}
        disabled={!canNavigate}
        title={t("toolbar.next")}
        type="button"
        onClick={() => handle?.next()}
      >
        <DownIcon aria-hidden="true" />
      </button>
      <button
        aria-label={t("toolbar.closeSearch")}
        className={`${prefixCls}__search-close`}
        title={t("toolbar.closeSearch")}
        type="button"
        onClick={onClose}
      >
        <CloseIcon aria-hidden="true" />
      </button>
    </div>
  );
};
