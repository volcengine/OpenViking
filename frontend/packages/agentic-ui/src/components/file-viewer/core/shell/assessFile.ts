/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { EnvCapabilities } from "../../shared";
import type { ResolvedContent } from "../resource";
import {
  SKIP_ASSESS,
  type Admission,
  type FileAdapter,
  type FileViewerCoreProps,
} from "../types";
import { getAdapterFileType } from "./helpers";

interface AssessFileOptions {
  adapter: FileAdapter;
  content: ResolvedContent;
  env: EnvCapabilities;
  source: FileViewerCoreProps["source"];
}

export const assessFile = async ({
  adapter,
  content,
  env,
  source,
}: AssessFileOptions): Promise<Admission> => {
  const meta = await content.getMeta();
  const context = {
    env,
    fileName: meta.fileName,
    fileType: getAdapterFileType(adapter, source),
    mimeType: meta.mimeType,
    size: meta.fileSize,
  };
  if (adapter.assess === SKIP_ASSESS) return { mode: "full" };
  return adapter.assess ? adapter.assess(content, context) : { mode: "full" };
};
