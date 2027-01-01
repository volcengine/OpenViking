/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useRendererLoading } from "../../core/use-renderer-loading";

import { useConfig } from "../../../config-provider";
import DOMPurify from "dompurify";
import { type FC, useEffect, useMemo, useRef, useState } from "react";

import type {
  ContentRendererProps,
  FileViewerSelection,
} from "../../core/types";
import { resolveAnnotationTheme, useDecodedText } from "../../shared";
import { CodeViewer } from "../code/CodeViewer";
import {
  createBridgeSecret,
  createHtmlBridgeDocument,
  type HtmlBridgeConfig,
  isTrustedHtmlBridgeMessage,
  serializeHtmlBridgeAnnotations,
  toHtmlBridgeSelection,
  HTML_BRIDGE_CHANNEL,
} from "./htmlBridge";

const SRCDOC_LIMIT = 2 * 1024 * 1024;
interface Props extends ContentRendererProps {
  emitSelection?: (selection: FileViewerSelection | null) => void;
}

export const sanitizeHtmlDocument = (
  source: string,
  bridge?: HtmlBridgeConfig,
  theme: ContentRendererProps["theme"] = "light",
) => {
  let sanitized = DOMPurify.sanitize(source, {
    FORBID_TAGS: ["script", "iframe", "object", "embed", "form", "base"],
    WHOLE_DOCUMENT: true,
  });
  if (typeof DOMParser !== "undefined") {
    const document = new DOMParser().parseFromString(sanitized, "text/html");
    document
      .querySelectorAll("script,iframe,object,embed,form,base")
      .forEach((element) => element.remove());
    document.querySelectorAll("*").forEach((element) => {
      Array.from(element.attributes).forEach((attribute) => {
        const name = attribute.name.toLowerCase();
        const value = attribute.value.trim().toLowerCase();
        if (
          name.startsWith("on") ||
          ((name === "href" || name === "src" || name === "action") &&
            value.startsWith("javascript:"))
        ) {
          element.removeAttribute(attribute.name);
        }
      });
    });
    sanitized = document.documentElement.outerHTML;
  }
  return createHtmlBridgeDocument(sanitized, bridge, theme);
};

const HtmlPreview: FC<Props> = ({
  admission,
  annotations = [],
  content,
  emitSelection,
  fileName,
  onLoadingChange,
  theme,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");

  const { text, loading } = useDecodedText(content, admission);
  const [displayedHtml, setDisplayedHtml] = useState<string>();
  const bridgeEnabled = annotations.length > 0 || emitSelection !== undefined;
  const bridgeSecrets = useMemo(() => {
    if (!bridgeEnabled) return undefined;
    const contentIdentity = text;
    void contentIdentity;
    return { nonce: createBridgeSecret(), token: createBridgeSecret() };
  }, [bridgeEnabled, text]);
  const finalHtml = useMemo(
    () =>
      sanitizeHtmlDocument(
        text,
        bridgeSecrets
          ? {
              annotations: [],
              enableSelection: emitSelection !== undefined,
              ...bridgeSecrets,
            }
          : undefined,
        theme,
      ),
    [bridgeSecrets, emitSelection, text, theme],
  );
  useRendererLoading(onLoadingChange, loading || displayedHtml !== finalHtml);
  const byteLength = useMemo(
    () => new TextEncoder().encode(finalHtml).byteLength,
    [finalHtml],
  );
  const useObjectUrl = byteLength > SRCDOC_LIMIT;
  const [objectUrl, setObjectUrl] = useState<string>();
  const iframeRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe || !bridgeSecrets) return;
    const postAnnotations = () => {
      const annotationTheme = resolveAnnotationTheme(iframe);
      iframe.contentWindow?.postMessage(
        {
          annotations: serializeHtmlBridgeAnnotations(
            annotations,
            annotationTheme,
          ),
          channel: HTML_BRIDGE_CHANNEL,
          token: bridgeSecrets.token,
          type: "annotations:set",
        },
        "*",
      );
    };
    const handleMessage = (event: MessageEvent) => {
      if (!isTrustedHtmlBridgeMessage(event, iframe, bridgeSecrets.token)) {
        return;
      }
      if (event.data.type === "ready") {
        postAnnotations();
        return;
      }
      emitSelection?.(
        event.data.payload ? toHtmlBridgeSelection(event.data.payload) : null,
      );
    };
    window.addEventListener("message", handleMessage);
    postAnnotations();
    return () => window.removeEventListener("message", handleMessage);
  }, [annotations, bridgeSecrets, emitSelection]);

  useEffect(() => {
    if (!useObjectUrl || !finalHtml) {
      setObjectUrl(undefined);
      return;
    }
    const url = URL.createObjectURL(
      new Blob([finalHtml], { type: "text/html;charset=utf-8" }),
    );
    setObjectUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [finalHtml, useObjectUrl]);

  const loaded = text.length > 0;

  return (
    <div
      className={`${prefixCls}-html`}
      data-theme={theme}
      role="region"
      aria-label={fileName}
    >
      {admission.mode === "partial" && (
        <div className={`${prefixCls}-html__partial`} role="note">
          Partial preview
        </div>
      )}
      {loaded && (
        <iframe
          key={useObjectUrl ? `blob-${byteLength}` : `doc-${byteLength}`}
          className={`${prefixCls}-html__frame`}
          ref={iframeRef}
          referrerPolicy="no-referrer"
          sandbox={bridgeEnabled ? "allow-scripts" : ""}
          src={useObjectUrl ? objectUrl : undefined}
          srcDoc={useObjectUrl ? undefined : finalHtml}
          onLoad={() => {
            if (!loading) setDisplayedHtml(finalHtml);
          }}
          title={fileName ?? "HTML preview"}
        />
      )}
    </div>
  );
};

export const HtmlViewer: FC<Props> = (props) => {
  if (props.viewMode === "source") {
    return (
      <CodeViewer
        {...props}
        emitSelection={props.emitSelection}
        options={{ language: "markup", showLineNumbers: true }}
      />
    );
  }
  return <HtmlPreview {...props} />;
};

export const createHtmlViewerComponent = (
  emitSelection?: (selection: FileViewerSelection | null) => void,
): FC<ContentRendererProps> => {
  const HtmlViewerWithSelection: FC<ContentRendererProps> = (props) => (
    <HtmlViewer {...props} emitSelection={emitSelection} />
  );
  return HtmlViewerWithSelection;
};

export { SRCDOC_LIMIT };
