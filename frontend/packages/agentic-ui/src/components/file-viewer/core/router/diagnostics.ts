/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ErasedFileAdapter, FileAdapter } from "../types";

const fail = (path: string, message: string): never => {
  throw new Error(`[FileViewer] Invalid adapter ${path}: ${message}`);
};

const validateStringMatches = (
  adapterName: string,
  values: unknown,
  field: "extensions" | "fileTypes" | "mimeTypes",
  validate: (value: string) => boolean,
  requirement: string,
) => {
  if (values === undefined) return false;
  if (!Array.isArray(values)) {
    fail(`"${adapterName}".match.${field}`, "expected an array");
  }
  const items = values as unknown[];
  items.forEach((value, index) => {
    const path = `"${adapterName}".match.${field}[${index}]`;
    if (typeof value !== "string" || !validate(value)) {
      fail(path, requirement);
    }
  });
  return items.length > 0;
};

const validateAdapterShape = (
  candidate: ErasedFileAdapter,
  index: number,
): ErasedFileAdapter => {
  const value = candidate as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(`[${index}]`, "expected an object");
  }
  const adapter = value as Partial<FileAdapter>;
  if (typeof adapter.name !== "string" || adapter.name.trim().length === 0) {
    fail(`[${index}].name`, "expected a non-empty string");
  }
  const name = adapter.name as string;
  if (
    !adapter.match ||
    typeof adapter.match !== "object" ||
    Array.isArray(adapter.match)
  ) {
    fail(`"${name}".match`, "expected an object");
  }
  if (typeof adapter.load !== "function") {
    fail(`"${name}".load`, "expected a function");
  }
  if (
    adapter.validate !== undefined &&
    typeof adapter.validate !== "function"
  ) {
    fail(`"${name}".validate`, "expected a function");
  }

  const match = adapter.match as FileAdapter["match"];
  const hasExtensions = validateStringMatches(
    name,
    match.extensions,
    "extensions",
    (extension) =>
      extension.trim().length > 0 && !extension.trim().startsWith("."),
    "expected a non-empty extension without a leading dot",
  );
  const hasFileTypes = validateStringMatches(
    name,
    match.fileTypes,
    "fileTypes",
    (fileType) => fileType.trim().length > 0,
    "expected a non-empty string",
  );
  const hasMimeTypes = validateStringMatches(
    name,
    match.mimeTypes,
    "mimeTypes",
    (mimeType) => mimeType.trim().includes("/"),
    'expected a MIME type containing "/"',
  );
  if (match.sniff !== undefined && typeof match.sniff !== "function") {
    fail(`"${name}".match.sniff`, "expected a function");
  }
  if (
    !hasExtensions &&
    !hasFileTypes &&
    !hasMimeTypes &&
    typeof match.sniff !== "function"
  ) {
    fail(`"${name}".match`, "expected at least one non-empty match dimension");
  }
  return adapter as ErasedFileAdapter;
};

/** Core 内部用于确定诊断级别与收集告警的运行环境边界。 */
export interface DiagnosticContext {
  /** 覆盖当前构建环境；默认读取 `process.env.NODE_ENV`。 */
  environment?: string;
  /** 覆盖告警接收器；默认使用 `console.warn`。 */
  warn?: (message: string) => void;
}

const isDevelopment = (context: DiagnosticContext) => {
  const environment =
    context.environment ??
    (typeof process === "undefined" ? undefined : process.env.NODE_ENV);
  return environment !== "production";
};

const emitWarning = (context: DiagnosticContext, message: string) => {
  if (context.warn) {
    context.warn(message);
    return;
  }
  console.warn(message);
};

export const validateAdapterList = (
  adapters: readonly ErasedFileAdapter[],
  context: DiagnosticContext = {},
): readonly ErasedFileAdapter[] => {
  if (adapters.length === 0 && isDevelopment(context)) {
    emitWarning(context, "[FileViewer] No adapters are registered.");
  }

  const names = new Map<string, number>();
  return adapters.map((candidate, index) => {
    const adapter = validateAdapterShape(candidate, index);
    const firstIndex = names.get(adapter.name);
    if (firstIndex !== undefined) {
      throw new Error(
        `[FileViewer] Adapter name conflict "${adapter.name}" between adapters[${firstIndex}] and adapters[${index}].`,
      );
    }
    names.set(adapter.name, index);
    adapter.validate?.();
    return adapter;
  });
};

export const warnUnmatchedExplicitFileType = (
  fileType: string,
  candidates: Iterable<string>,
  context: DiagnosticContext = {},
) => {
  if (!isDevelopment(context)) return;
  const registered = Array.from(candidates);
  emitWarning(
    context,
    `[FileViewer] Explicit fileType "${fileType}" did not match any adapter. Registered fileTypes: ${registered.length > 0 ? registered.join(", ") : "(none)"}.`,
  );
};
