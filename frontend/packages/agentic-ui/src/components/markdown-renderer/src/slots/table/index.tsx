/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import { useCallback, useLayoutEffect, useRef } from "react";

import type { MDRendererTableProps } from "../../types";

const getPixelValue = (value: string) => Number.parseFloat(value) || 0;

const useTableSpillover = () => {
  const tableRootRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const updateScrollDataAttributes = useCallback(() => {
    const tableRoot = tableRootRef.current;
    const container = scrollContainerRef.current;

    if (!tableRoot || !container) {
      return;
    }

    const { scrollLeft } = container;
    const scrollRight =
      container.scrollWidth - container.clientWidth - scrollLeft;
    const { paddingLeft, paddingRight } = getComputedStyle(container);
    const parsedPaddingLeft = getPixelValue(paddingLeft);
    const parsedPaddingRight = getPixelValue(paddingRight);
    const isOverflow =
      Math.abs(container.scrollWidth - container.clientWidth) > 1;
    const isAtStart = Math.abs(scrollLeft) < 1;
    const isStartOverflow = scrollLeft - parsedPaddingLeft > 1;
    const isAtEnd = Math.abs(scrollRight) < 1;
    const isEndOverflow = scrollRight - parsedPaddingRight > 1;

    tableRoot.setAttribute(
      "data-scroll-inline-overflow",
      isOverflow ? "true" : "false",
    );
    tableRoot.setAttribute(
      "data-scroll-inline-at-start",
      isAtStart ? "true" : "false",
    );
    tableRoot.setAttribute(
      "data-scroll-inline-start-overflow",
      isStartOverflow ? "true" : "false",
    );
    tableRoot.setAttribute(
      "data-scroll-inline-at-end",
      isAtEnd ? "true" : "false",
    );
    tableRoot.setAttribute(
      "data-scroll-inline-end-overflow",
      isEndOverflow ? "true" : "false",
    );
  }, []);

  useLayoutEffect(() => {
    updateScrollDataAttributes();
  }, [updateScrollDataAttributes]);

  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") {
      return;
    }

    const container = scrollContainerRef.current;
    const table = Array.from(container?.children ?? []).find(
      (child): child is HTMLTableElement => child.tagName === "TABLE",
    );

    if (!container || !table) {
      return;
    }

    const containerObserver = new ResizeObserver(updateScrollDataAttributes);
    const tableObserver = new ResizeObserver(updateScrollDataAttributes);

    containerObserver.observe(container);
    tableObserver.observe(table);

    return () => {
      containerObserver.disconnect();
      tableObserver.disconnect();
    };
  }, [updateScrollDataAttributes]);

  return {
    tableRootRef,
    scrollContainerRef,
    updateScrollDataAttributes,
  };
};

export const Table = ({
  className,
  children,
  raw: _raw,
  parents: _parents,
  ...props
}: MDRendererTableProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");

  const { tableRootRef, scrollContainerRef, updateScrollDataAttributes } =
    useTableSpillover();

  return (
    <div
      {...props}
      ref={tableRootRef}
      className={clsx(
        `${prefixCls}__table-root`,
        "mdbox-table-root",
        className,
      )}
    >
      <div
        ref={scrollContainerRef}
        className={`${prefixCls}__table-scroll mdbox-table-scroll-container`}
        onScroll={updateScrollDataAttributes}
      >
        {children}
      </div>
    </div>
  );
};

export default Table;
