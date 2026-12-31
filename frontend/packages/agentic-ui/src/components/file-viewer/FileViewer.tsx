/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { type FC, useCallback, useMemo, useRef } from "react";

import { code } from "./adapters/code";
import { diff } from "./adapters/diff";
import { cad } from "./adapters/cad";
import { html } from "./adapters/html";
import { image } from "./adapters/image";
import { json } from "./adapters/json";
import { markdown } from "./adapters/markdown";
import { media } from "./adapters/media";
import { model3d } from "./adapters/model-3d";
import { pdf } from "./adapters/pdf";
import { powerpoint } from "./adapters/powerpoint";
import { table } from "./adapters/table";
import { stepSource } from "./adapters/step";
import { text } from "./adapters/text";
import { word } from "./adapters/word";
import { FileViewerCore } from "./core/shell";
import type { FileViewerLinkClickHandler, FileViewerProps } from "./types";

type Props = FileViewerProps;

const createBuiltinAdapters = (
  documentBackdrop: boolean,
  onLinkClick?: FileViewerLinkClickHandler,
  allowedLinkProtocols?: readonly string[],
) =>
  [
    powerpoint({ documentBackdrop }),
    word({ documentBackdrop }),
    table(),
    model3d(),
    cad(),
    html(),
    json(),
    image(),
    media(),
    pdf({ documentBackdrop }),
    diff(),
    code(),
    markdown({ onLinkClick, allowedLinkProtocols }),
    text(),
  ] as const;

/** 使用全部内置格式能力的一体化文件预览组件。 */
export const FileViewer: FC<Props> = ({
  documentBackdrop = true,
  onLinkClick,
  allowedLinkProtocols,
  ...props
}) => {
  const onLinkClickRef = useRef(onLinkClick);
  onLinkClickRef.current = onLinkClick;
  const handleLinkClick = useCallback<FileViewerLinkClickHandler>(
    (event, link) => onLinkClickRef.current?.(event, link),
    [],
  );
  const hasOnLinkClick = Boolean(onLinkClick);
  const adapters = useMemo(
    () =>
      createBuiltinAdapters(
        documentBackdrop,
        hasOnLinkClick ? handleLinkClick : undefined,
        allowedLinkProtocols,
      ),
    [documentBackdrop, handleLinkClick, hasOnLinkClick, allowedLinkProtocols],
  );
  const source = useMemo(() => stepSource(props.source), [props.source]);
  return <FileViewerCore {...props} source={source} adapters={adapters} />;
};
