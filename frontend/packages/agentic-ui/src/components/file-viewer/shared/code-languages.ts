/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { EXTENSION_LANGUAGE } from "./code-language-map";

export const getLanguageFromFileName = (fileName?: string) => {
  if (!fileName) return undefined;
  const lowerName = fileName.toLowerCase();
  const baseName = lowerName.split("/").at(-1) ?? lowerName;
  if (baseName === "dockerfile") return "docker";
  if (baseName === "makefile") return "makefile";
  const extension = baseName.split(".").at(-1);
  return extension
    ? EXTENSION_LANGUAGE[extension as keyof typeof EXTENSION_LANGUAGE]
    : undefined;
};

export const resolveCodeLanguage = (
  fileName: string | undefined,
  forcedLanguage?: string,
) => {
  if (forcedLanguage) return forcedLanguage;
  return getLanguageFromFileName(fileName);
};
