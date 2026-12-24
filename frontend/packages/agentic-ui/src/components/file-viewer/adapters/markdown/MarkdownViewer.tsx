/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useRendererLoading } from "../../core/use-renderer-loading";

import { useConfig } from "../../../config-provider";
import { clsx } from "clsx";
import { type FC, useCallback, useRef, useState } from "react";

import { MDRendererLazy as MDRenderer } from "../../../markdown-renderer/src/lazy";
import type { MDRendererController } from "../../../markdown-renderer/src/types";
import type {
  ContentRendererProps,
  DOMAnchor,
  FileViewerAnnotation,
  FileViewerSelection,
} from "../../core/types";
import {
  resolveDOMAnchor,
  useDecodedText,
  useDOMAnnotations,
  useDOMSearch,
  useDOMSelection,
} from "../../shared";
import type { MarkdownAdapterOptions } from "./index";
import { CodeViewer } from "../code/CodeViewer";

interface Props extends ContentRendererProps, MarkdownAdapterOptions {
  emitSelection?: (selection: FileViewerSelection | null) => void;
}

const MarkdownPreview: FC<Props> = ({
  admission,
  annotations = [],
  content,
  emitSelection,
  fileName,
  onLoadingChange,
  fileType,
  onLinkClick,
  allowedLinkProtocols,
  onViewerStateChange,
  registerHandle,
  rendererProps,
  resources,
  theme,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");
  const {
    className,
    eventCallbacks,
    imageOptions,
    onFinished,
    ...restRendererProps
  } = rendererProps ?? {};

  const { text, loading } = useDecodedText(content, admission);
  const [renderedText, setRenderedText] = useState<string>();
  const controllerRef = useRef<MDRendererController>(null);
  const rootRef = useRef<HTMLElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [rootVersion, setRootVersion] = useState(0);
  useRendererLoading(onLoadingChange, loading || renderedText !== text);
  const handleFinished = useCallback(() => {
    setRenderedText(text);
    rootRef.current = controllerRef.current?.getRootElement() ?? null;
    setRootVersion((value) => value + 1);
    onFinished?.();
  }, [text, onFinished]);
  const resolveAnnotationRange = useCallback(
    (root: HTMLElement, annotation: FileViewerAnnotation) => {
      const anchor = annotation.anchor as Partial<DOMAnchor>;
      return typeof anchor.xpath === "string" &&
        typeof anchor.startOffset === "number" &&
        typeof anchor.endOffset === "number"
        ? resolveDOMAnchor(root, anchor as DOMAnchor)
        : null;
    },
    [],
  );
  useDOMAnnotations({
    annotations,
    resolveRange: resolveAnnotationRange,
    rootRef,
    rootVersion,
  });
  useDOMSearch({
    onViewerStateChange,
    partial: admission.mode === "partial",
    registerHandle,
    rootRef,
    rootVersion,
    scrollContainerRef,
  });
  useDOMSelection({
    emitSelection,
    fileType,
    mode: "preview",
    rootRef,
    rootVersion,
  });

  const resolveImage = useCallback(
    async (src: string) => {
      const resource = resources.get(src);
      if (resource) return resource.getObjectURL();

      // 伴随资源按原始地址匹配，仅未命中时执行底层图片的地址处理。
      const next =
        imageOptions?.forceHttps && src.startsWith("http://")
          ? src.replace("http://", "https://")
          : src;
      try {
        return (await imageOptions?.processSrcBeforeLoad?.(next)) || next;
      } catch {
        return next;
      }
    },
    [resources, imageOptions?.forceHttps, imageOptions?.processSrcBeforeLoad],
  );

  return (
    <div
      className={`${prefixCls}-markdown`}
      data-theme={theme}
      ref={scrollContainerRef}
      role="region"
      aria-label={fileName}
    >
      {admission.mode === "partial" && (
        <div className={`${prefixCls}-markdown__partial`} role="note">
          Partial preview
        </div>
      )}
      {!loading && (
        <MDRenderer
          {...restRendererProps}
          className={clsx(`${prefixCls}-markdown__content`, className)}
          imageOptions={{
            ...imageOptions,
            forceHttps: false,
            processSrcBeforeLoad: resolveImage,
          }}
          markdown={text}
          onFinished={handleFinished}
          allowedLinkProtocols={allowedLinkProtocols}
          linkPolicy={
            onLinkClick
              ? { render: true, callback: true, navigation: "callback" }
              : restRendererProps.linkPolicy
          }
          eventCallbacks={{
            ...eventCallbacks,
            onLinkClick: onLinkClick
              ? (event, link) => {
                  onLinkClick(event, { url: link.url, fileName, fileType });
                }
              : eventCallbacks?.onLinkClick,
          }}
          ref={controllerRef}
        />
      )}
    </div>
  );
};

export const MarkdownViewer: FC<Props> = (props) => {
  if (props.viewMode === "source") {
    return (
      <CodeViewer
        {...props}
        emitSelection={props.emitSelection}
        options={{ language: "markdown", showLineNumbers: true }}
      />
    );
  }
  return <MarkdownPreview {...props} />;
};

export const createMarkdownViewerComponent = (
  options: MarkdownAdapterOptions,
  emitSelection?: (selection: FileViewerSelection | null) => void,
): FC<ContentRendererProps> => {
  const MarkdownViewerWithSelection: FC<ContentRendererProps> = (props) => (
    <MarkdownViewer {...props} {...options} emitSelection={emitSelection} />
  );
  return MarkdownViewerWithSelection;
};
