/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import { Button, Pagination, Radio, Tooltip } from "@arco-design/web-react";
import { Maximize2, Minimize2 } from "lucide-react";
import type { CSSProperties, Dispatch, FC, SetStateAction } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type { MessageKey } from "../../shared";
import { ReactComponent as PreviewIcon } from "../../assets/view-preview.svg";
import { ReactComponent as SourceIcon } from "../../assets/view-source.svg";
import { ReactComponent as SearchIcon } from "../../assets/toolbar-search.svg";
import { ReactComponent as DownloadIcon } from "../../assets/toolbar-download.svg";
import { ReactComponent as PageChevronIcon } from "../../assets/toolbar-page-chevron.svg";
import { ReactComponent as ResetZoomIcon } from "../../assets/toolbar-reset-zoom.svg";
import type { DownloadReason } from "../capabilities";
import type {
  ViewerHandle,
  ViewerState,
  ViewerViewMode,
  ViewerViewModeOption,
} from "../types";
import {
  TOOLBAR_ICON_BUTTON_PROPS,
  TOOLBAR_TEXT_BUTTON_PROPS,
} from "./buttonProps";
import { FileViewerSearchControls } from "./FileViewerSearchControls";
import { FileViewerZoomControls } from "./FileViewerZoomControls";
import type { RuntimeCapabilities } from "./helpers";

type Translate = (key: MessageKey) => string;
type ToolbarLayout = "centered" | "split" | "stacked";

const searchRoots = new Set<HTMLElement>();
let activeSearchRoot: HTMLElement | null = null;

interface Props {
  capabilities: RuntimeCapabilities;
  currentViewMode?: ViewerViewMode;
  download: (reason: DownloadReason) => Promise<void>;
  isFullscreen: boolean;
  /** 请求切换视图模式；由 Core 决定写入受控回调或内部状态。 */
  onViewModeChange: (viewMode: ViewerViewMode) => void;
  searchQuery: string;
  setSearchQuery: Dispatch<SetStateAction<string>>;
  setViewerState: Dispatch<SetStateAction<ViewerState>>;
  supportedViewModes?: readonly ViewerViewModeOption[];
  t: Translate;
  toggleFullscreen: () => void;
  viewerHandle: ViewerHandle | null;
  viewerState: ViewerState;
}

export const FileViewerToolbar: FC<Props> = ({
  capabilities,
  currentViewMode,
  download,
  isFullscreen,
  onViewModeChange,
  searchQuery,
  setSearchQuery,
  setViewerState,
  supportedViewModes,
  t,
  toggleFullscreen,
  viewerHandle,
  viewerState,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");
  const toolbarRef = useRef<HTMLDivElement>(null);
  const startRef = useRef<HTMLDivElement>(null);
  const centerRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [layout, setLayout] = useState<ToolbarLayout>("centered");

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery("");
    viewerHandle?.search?.clear();
    toolbarRef.current
      ?.closest<HTMLElement>("[data-agentic-file-viewer]")
      ?.focus({ preventScroll: true });
  }, [setSearchQuery, viewerHandle]);

  useEffect(() => {
    if (!searchOpen) return;
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  }, [searchOpen]);

  useEffect(() => {
    if (!capabilities.search) return;
    const root = toolbarRef.current?.closest<HTMLElement>(
      "[data-agentic-file-viewer]",
    );
    if (!root) return;
    searchRoots.add(root);
    const activate = () => {
      activeSearchRoot = root;
    };
    const openWithShortcut = (event: KeyboardEvent) => {
      if (
        event.key.toLowerCase() !== "f" ||
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        (activeSearchRoot ?? searchRoots.values().next().value) !== root
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setSearchOpen(true);
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    };
    root.addEventListener("pointerdown", activate);
    root.addEventListener("focusin", activate);
    window.addEventListener("keydown", openWithShortcut, true);
    return () => {
      root.removeEventListener("pointerdown", activate);
      root.removeEventListener("focusin", activate);
      window.removeEventListener("keydown", openWithShortcut, true);
      searchRoots.delete(root);
      if (activeSearchRoot === root) activeSearchRoot = null;
    };
  }, [capabilities.search]);

  useEffect(() => {
    if (!searchOpen) return;
    const dismissSearch = (event: KeyboardEvent) => {
      const root = toolbarRef.current?.closest<HTMLElement>(
        "[data-agentic-file-viewer]",
      );
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        (activeSearchRoot && activeSearchRoot !== root)
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      closeSearch();
    };
    window.addEventListener("keydown", dismissSearch, true);
    return () => window.removeEventListener("keydown", dismissSearch, true);
  }, [closeSearch, searchOpen]);

  const search = viewerState.search;
  const page = viewerState.page;
  const selectionTool =
    viewerState.selectionTool ?? viewerHandle?.selectionTool?.getState?.();
  const zoom = viewerState.zoom;

  const measureLayout = useCallback(() => {
    const toolbar = toolbarRef.current;
    const start = startRef.current;
    const center = centerRef.current;
    const end = endRef.current;
    if (!toolbar || !start || !center || !end) return;

    const styles = getComputedStyle(toolbar);
    const padding =
      (Number.parseFloat(styles.paddingLeft) || 0) +
      (Number.parseFloat(styles.paddingRight) || 0);
    const gap = Number.parseFloat(styles.columnGap) || 0;
    const available = toolbar.clientWidth - padding;
    const startWidth = start.scrollWidth;
    const centerWidth = center.scrollWidth;
    const endWidth = end.scrollWidth;
    // 中间列以整条工具栏为中心，两侧都要为较宽的一侧留出空间。
    const next: ToolbarLayout =
      available >= centerWidth + 2 * Math.max(startWidth, endWidth) + 2 * gap
        ? "centered"
        : available >= startWidth + endWidth + gap
          ? "split"
          : "stacked";
    setLayout((current) => (current === next ? current : next));
  }, []);

  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    const start = startRef.current;
    const center = centerRef.current;
    const end = endRef.current;
    if (!toolbar || !start || !center || !end) return;

    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(measureLayout);
    for (const element of [toolbar, start, center, end])
      observer?.observe(element);
    if (!observer) window.addEventListener("resize", measureLayout);
    return () => {
      observer?.disconnect();
      if (!observer) window.removeEventListener("resize", measureLayout);
    };
  }, [measureLayout]);

  useLayoutEffect(() => {
    measureLayout();
  });

  const isPreviewSourceToggle =
    supportedViewModes?.length === 2 &&
    supportedViewModes.some(({ value }) => value === "preview") &&
    supportedViewModes.some(({ value }) => value === "source");
  const viewModeToggleClassName = isPreviewSourceToggle
    ? `${prefixCls}__view-mode-toggle ${prefixCls}__view-mode-toggle--${currentViewMode === "preview" ? "preview" : "source"}`
    : supportedViewModes?.length === 2
      ? `${prefixCls}__view-mode-toggle--text`
      : undefined;
  const viewModeOptions = isPreviewSourceToggle
    ? supportedViewModes.map(({ disabled, label, value }) => ({
        disabled,
        label: (
          <span className={`${prefixCls}__view-mode-option`}>
            {value === "preview" ? (
              <PreviewIcon
                aria-hidden="true"
                className={`${prefixCls}__view-mode-icon`}
              />
            ) : (
              <SourceIcon
                aria-hidden="true"
                className={`${prefixCls}__view-mode-icon`}
              />
            )}
            <span className={`${prefixCls}__view-mode-label`}>{label}</span>
          </span>
        ),
        value,
      }))
    : supportedViewModes
      ? [...supportedViewModes]
      : undefined;

  return (
    <div
      ref={toolbarRef}
      className={`${prefixCls}__toolbar`}
      data-layout={layout}
    >
      <div ref={startRef} className={`${prefixCls}__toolbar-start`}>
        {capabilities.viewMode && (
          <div className={`${prefixCls}__group`}>
            <Radio.Group
              className={viewModeToggleClassName}
              type="button"
              size="mini"
              value={currentViewMode}
              options={viewModeOptions}
              onChange={(mode) => onViewModeChange(mode as ViewerViewMode)}
            />
          </div>
        )}
      </div>
      <div ref={centerRef} className={`${prefixCls}__toolbar-center`}>
        {capabilities.page && (
          <div className={`${prefixCls}__group`}>
            <Pagination
              className={`${prefixCls}__pagination`}
              current={page?.current ?? 1}
              disabled={!page || page.total <= 0}
              icons={{
                prev: (
                  <PageChevronIcon
                    aria-hidden="true"
                    className={`${prefixCls}__page-chevron--previous`}
                  />
                ),
                next: <PageChevronIcon aria-hidden="true" />,
              }}
              pageSize={1}
              showJumper
              simple
              size="mini"
              style={
                {
                  "--agentic-file-viewer-page-number-width": `${Math.max(20, String(page?.total ?? 0).length * 8 + 8)}px`,
                } as CSSProperties
              }
              total={page?.total ?? 0}
              onChange={(value) => viewerHandle?.page?.goTo(value)}
            />
          </div>
        )}
        {capabilities.page && capabilities.zoom && (
          <span
            aria-hidden="true"
            className={`${prefixCls}__toolbar-divider`}
          />
        )}
        {capabilities.zoom && (
          <FileViewerZoomControls
            handle={viewerHandle?.zoom}
            state={zoom}
            t={t}
          />
        )}
      </div>
      <div ref={endRef} className={`${prefixCls}__toolbar-end`}>
        {capabilities.selectionTool && viewerHandle?.selectionTool && (
          <div className={`${prefixCls}__group`}>
            <Button
              {...TOOLBAR_TEXT_BUTTON_PROPS}
              type={selectionTool?.active ? "primary" : "outline"}
              disabled={selectionTool?.enabled === false}
              onClick={() => {
                viewerHandle.selectionTool?.toggle();
                const next = viewerHandle.selectionTool?.getState?.();
                if (next) {
                  setViewerState((current) => ({
                    ...current,
                    selectionTool: next,
                  }));
                }
              }}
            >
              {selectionTool?.label ?? t("toolbar.selectionTool")}
            </Button>
          </div>
        )}
        {capabilities.zoom && (
          <Tooltip content={t("toolbar.resetZoom")} position="top">
            <Button
              {...TOOLBAR_ICON_BUTTON_PROPS}
              aria-label={t("toolbar.resetZoom")}
              className={`${prefixCls}__toolbar-action`}
              icon={<ResetZoomIcon aria-hidden="true" />}
              onClick={() => viewerHandle?.zoom?.reset()}
            />
          </Tooltip>
        )}
        {capabilities.search && (
          <Tooltip content={t("toolbar.search")} position="top">
            <Button
              {...TOOLBAR_ICON_BUTTON_PROPS}
              aria-label={t("toolbar.search")}
              aria-expanded={searchOpen}
              className={`${prefixCls}__toolbar-action ${prefixCls}__search-trigger${searchOpen ? ` ${prefixCls}__search-trigger--active` : ""}`}
              icon={<SearchIcon aria-hidden="true" />}
              onClick={() => {
                if (searchOpen) closeSearch();
                else setSearchOpen(true);
              }}
            />
          </Tooltip>
        )}
        {capabilities.download && (
          <Tooltip content={t("toolbar.download")} position="top">
            <Button
              {...TOOLBAR_ICON_BUTTON_PROPS}
              aria-label={t("toolbar.download")}
              className={`${prefixCls}__toolbar-action`}
              icon={<DownloadIcon aria-hidden="true" />}
              onClick={() => void download("unsupported")}
            />
          </Tooltip>
        )}
        {capabilities.fullscreen && (
          <Tooltip
            content={
              isFullscreen
                ? t("toolbar.exitFullscreen")
                : t("toolbar.fullscreen")
            }
            position="top"
          >
            <Button
              {...TOOLBAR_ICON_BUTTON_PROPS}
              aria-label={
                isFullscreen
                  ? t("toolbar.exitFullscreen")
                  : t("toolbar.enterFullscreen")
              }
              aria-pressed={isFullscreen}
              className={`${prefixCls}__toolbar-action`}
              icon={
                isFullscreen ? (
                  <Minimize2 aria-hidden="true" size={12} strokeWidth={1.25} />
                ) : (
                  <Maximize2 aria-hidden="true" size={12} strokeWidth={1.25} />
                )
              }
              onClick={toggleFullscreen}
            />
          </Tooltip>
        )}
      </div>
      {capabilities.search && searchOpen && (
        <FileViewerSearchControls
          handle={viewerHandle?.search}
          inputRef={searchInputRef}
          onClose={closeSearch}
          query={searchQuery}
          setQuery={setSearchQuery}
          state={search}
          t={t}
        />
      )}
    </div>
  );
};
