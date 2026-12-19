/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../../../../../../config-provider";

import type React from "react";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";

import classNames from "clsx";
import { IconCheck } from "@arco-design/web-react/icon/index.js";

import type {
  commandPanelConfig,
  commandPanelGroup,
  commandPanelItem,
  commandPanelOption,
} from "../../../interface";

/* -------------------------------------------------------------------------- */
/*                            shared list helpers                             */
/* -------------------------------------------------------------------------- */

export function getCommandItemKey(item: commandPanelItem) {
  return item.value ?? item.label;
}

function isGroupedOption(
  option: commandPanelOption,
): option is commandPanelGroup[] {
  return Boolean(option.length) && "items" in (option[0] as object);
}

export function normalizeGroups(
  option?: commandPanelOption,
): commandPanelGroup[] {
  if (!option?.length) {
    return [];
  }
  return isGroupedOption(option)
    ? option
    : [{ items: option as commandPanelItem[] }];
}

export function filterGroups(
  groups: commandPanelGroup[],
  query: string,
  filter?: commandPanelConfig["filter"],
): commandPanelGroup[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return groups;
  }
  const matches = (item: commandPanelItem) =>
    filter
      ? filter(item, query)
      : item.label.toLowerCase().includes(q) ||
        item.value?.toLowerCase().includes(q) ||
        item.description?.toLowerCase().includes(q);

  return groups
    .map((group) => ({ ...group, items: group.items.filter(matches) }))
    .filter((group) => group.items.length > 0);
}

/* -------------------------------------------------------------------------- */
/*                                  types                                      */
/* -------------------------------------------------------------------------- */

export type CommandPanelListRef = {
  /** 处理键盘事件（上/下/Enter），返回是否已消费。供 Suggestion 或外部 input 转发 */
  onKeyDown: (event: KeyboardEvent | React.KeyboardEvent) => boolean;
  /** 移动高亮项 */
  move: (delta: number) => void;
  /** 选中当前高亮项 */
  selectActive: () => void;
};

export type CommandPanelListProps = {
  /** 数据源：扁平数组或分组数组 */
  option: commandPanelOption;
  /** 搜索关键字，组件内部按 filter 过滤 */
  query?: string;
  /** 自定义过滤逻辑 */
  filter?: commandPanelConfig["filter"];
  /** 选中项回调，group 为该项所属分组（扁平数据时为 undefined） */
  onSelect: (item: commandPanelItem, group?: commandPanelGroup) => void;
  /** 已选中的 value 列表，命中则在行尾显示对勾（用于下钻/多选场景） */
  selectedValues?: string[];
  /** 头部插槽（如下钻面板顶部的搜索框） */
  header?: React.ReactNode;
  /** 自定义单行渲染 */
  renderItem?: commandPanelConfig["renderItem"];
  /** 自定义分组标题渲染 */
  renderGroupTitle?: commandPanelConfig["renderGroupTitle"];
  /** 空态渲染 */
  renderEmpty?: commandPanelConfig["renderEmpty"];
  /**
   * 无结果时是否仍展示空态面板，默认 `true`。
   * 设为 `false` 时，若同时没有 renderEmpty/header，则整块隐藏面板（用于一级命令面板）。
   */
  showEmptyState?: boolean;
  /** 容器类名 */
  className?: string;
};

/* -------------------------------------------------------------------------- */
/*                          presentational component                          */
/* -------------------------------------------------------------------------- */

/**
 * 命令面板的纯展示列表：负责分组渲染、键盘高亮导航、选中对勾。
 * 不含定位与 Suggestion 逻辑，可被一级面板与业务下钻面板共用。
 */
const CommandPanelList = forwardRef<CommandPanelListRef, CommandPanelListProps>(
  (props, ref) => {
    const agenticConfig = useConfig();
    const prefixCls = agenticConfig.getPrefixCls("sender");

    const {
      option,
      query = "",
      filter,
      onSelect,
      selectedValues,
      header,
      renderItem,
      renderGroupTitle,
      renderEmpty,
      showEmptyState = false,
      className,
    } = props;

    const [activeIndex, setActiveIndex] = useState(0);
    const listRef = useRef<HTMLDivElement>(null);

    const groups = useMemo(
      () => filterGroups(normalizeGroups(option), query, filter),
      [option, query, filter],
    );

    const flatItems = useMemo(
      () => groups.flatMap((group) => group.items),
      [groups],
    );

    /** flatItems 同序的所属分组映射，用于选中时回传 group */
    const flatGroups = useMemo(
      () => groups.flatMap((group) => group.items.map(() => group)),
      [groups],
    );

    const selectableIndexes = useMemo(
      () =>
        flatItems.reduce<number[]>((acc, item, index) => {
          if (!item.disabled) {
            acc.push(index);
          }
          return acc;
        }, []),
      [flatItems],
    );

    useEffect(() => {
      setActiveIndex(selectableIndexes[0] ?? 0);
    }, [selectableIndexes]);

    useEffect(() => {
      const list = listRef.current;
      const node = list?.querySelector(
        `[data-cmd-index="${activeIndex}"]`,
      ) as HTMLElement | null;
      if (!list || !node) {
        return;
      }

      // 只滚动命令列表，避免 Portal 内的下钻面板带动文档页面滚动。
      const listRect = list.getBoundingClientRect();
      const nodeRect = node.getBoundingClientRect();
      if (nodeRect.top < listRect.top) {
        list.scrollTop -= listRect.top - nodeRect.top;
      } else if (nodeRect.bottom > listRect.bottom) {
        list.scrollTop += nodeRect.bottom - listRect.bottom;
      }
    }, [activeIndex]);

    const selectByIndex = (index: number) => {
      const item = flatItems[index];
      if (!item || item.disabled) {
        return;
      }
      onSelect(item, flatGroups[index]);
    };

    const move = (delta: number) => {
      if (!selectableIndexes.length) {
        return;
      }
      const pos = selectableIndexes.indexOf(activeIndex);
      const nextPos =
        (pos + delta + selectableIndexes.length) % selectableIndexes.length;
      setActiveIndex(selectableIndexes[nextPos] ?? 0);
    };

    useImperativeHandle(ref, () => ({
      move,
      selectActive: () => selectByIndex(activeIndex),
      onKeyDown: (event) => {
        if (event.key === "ArrowDown") {
          move(1);
          return true;
        }
        if (event.key === "ArrowUp") {
          move(-1);
          return true;
        }
        if (event.key === "Enter") {
          selectByIndex(activeIndex);
          return true;
        }
        return false;
      },
    }));

    const isSelected = (item: commandPanelItem) =>
      Boolean(selectedValues?.includes(getCommandItemKey(item)));

    const body = !flatItems.length
      ? renderEmpty
        ? renderEmpty(query)
        : null
      : (() => {
          let flatIndex = -1;
          return groups.map((group, groupIndex) => (
            <div
              className={`${prefixCls}-rich-text-area-extension-command-panel-slot-command-panel-list--group`}
              key={group.key ?? group.title ?? groupIndex}
            >
              {group.title ? (
                renderGroupTitle ? (
                  renderGroupTitle(group)
                ) : (
                  <div
                    className={`${prefixCls}-rich-text-area-extension-command-panel-slot-command-panel-list--group-title`}
                  >
                    {group.title}
                  </div>
                )
              ) : null}
              {group.items.map((item) => {
                flatIndex += 1;
                const index = flatIndex;
                const active = index === activeIndex;
                const commonProps = {
                  onMouseDown: (e: React.MouseEvent) => {
                    e.preventDefault();
                    e.stopPropagation();
                    selectByIndex(index);
                  },
                  onMouseEnter: (e: React.MouseEvent) => {
                    e.preventDefault();
                    if (!item.disabled) {
                      setActiveIndex(index);
                    }
                  },
                  key: getCommandItemKey(item),
                  active,
                  className: classNames(
                    `${prefixCls}-rich-text-area-extension-command-panel-slot-command-panel-list--item`,
                    {
                      [`${prefixCls}-rich-text-area-extension-command-panel-slot-command-panel-list--item-active`]:
                        active,
                      [`${prefixCls}-rich-text-area-extension-command-panel-slot-command-panel-list--item-disabled`]:
                        item.disabled,
                    },
                  ),
                };

                if (renderItem) {
                  return (
                    <div data-cmd-index={index} key={commonProps.key}>
                      {renderItem(item, commonProps)}
                    </div>
                  );
                }

                return (
                  <div
                    data-cmd-index={index}
                    key={commonProps.key}
                    className={commonProps.className}
                    onMouseDown={commonProps.onMouseDown}
                    onMouseEnter={commonProps.onMouseEnter}
                  >
                    {item.icon ? (
                      <span
                        className={`${prefixCls}-rich-text-area-extension-command-panel-slot-command-panel-list--item-icon`}
                      >
                        {item.icon}
                      </span>
                    ) : null}
                    <span
                      className={`${prefixCls}-rich-text-area-extension-command-panel-slot-command-panel-list--item-main`}
                    >
                      <span
                        className={`${prefixCls}-rich-text-area-extension-command-panel-slot-command-panel-list--item-label`}
                      >
                        {item.label}
                      </span>
                      {item.description ? (
                        <span
                          className={`${prefixCls}-rich-text-area-extension-command-panel-slot-command-panel-list--item-description`}
                        >
                          {item.description}
                        </span>
                      ) : null}
                    </span>
                    {item.suffix ? (
                      <span
                        className={`${prefixCls}-rich-text-area-extension-command-panel-slot-command-panel-list--item-suffix`}
                      >
                        {item.suffix}
                      </span>
                    ) : null}
                    {isSelected(item) ? (
                      <span
                        className={`${prefixCls}-rich-text-area-extension-command-panel-slot-command-panel-list--item-check`}
                      >
                        <IconCheck />
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ));
        })();

    return (
      <div
        ref={listRef}
        className={classNames(
          `${prefixCls}-rich-text-area-extension-command-panel-slot-command-panel-list--command-panel`,
          className,
        )}
        style={
          !showEmptyState && !flatItems.length && !renderEmpty && !header
            ? { display: "none" }
            : undefined
        }
      >
        {header ? (
          <div
            className={`${prefixCls}-rich-text-area-extension-command-panel-slot-command-panel-list--header`}
          >
            {header}
          </div>
        ) : null}
        {body}
      </div>
    );
  },
);

CommandPanelList.displayName = "CommandPanelList";

export default CommandPanelList;
