/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Admission, AdmissionPartialLimit, AssessContext } from "../types";
import type { ResolvedContent } from "../resource";

/** 文件大小策略；undefined 继承推荐值，false 关闭对应检查。单位为字节。 */
export interface FileSizeLimits {
  softBytes?: number | false;
  hardBytes?: number | false;
}

/** Adapter 通用大小策略，以及对其支持的各扩展名的逐字段覆盖。 */
export interface AdapterFileSizeOptions<Extension extends string = string>
  extends FileSizeLimits {
  byExtension?: Partial<Record<Extension, FileSizeLimits>>;
}

export const MIB = 1024 * 1024;

const checkLimit = (value: number | false | undefined) => {
  if (
    value !== undefined &&
    value !== false &&
    (!Number.isSafeInteger(value) || value < 0)
  ) {
    throw new RangeError(
      "File size limits must be non-negative safe integers or false.",
    );
  }
};

const mergeLimits = (
  ...layers: (FileSizeLimits | undefined)[]
): FileSizeLimits => {
  const result: FileSizeLimits = {};
  for (const layer of layers) {
    if (layer?.softBytes !== undefined) result.softBytes = layer.softBytes;
    if (layer?.hardBytes !== undefined) result.hardBytes = layer.hardBytes;
  }
  const { softBytes, hardBytes } = result;
  checkLimit(softBytes);
  checkLimit(hardBytes);
  if (
    typeof softBytes === "number" &&
    typeof hardBytes === "number" &&
    softBytes > hardBytes
  ) {
    throw new RangeError(
      "softBytes must not exceed hardBytes; use false to disable a check.",
    );
  }
  return result;
};

/** 仅提供通用算法；格式集合、推荐值与 MIME 对应关系由 Adapter 声明。 */
export const createFileSizePolicy = <Extension extends string>(
  extensions: readonly Extension[],
  defaults: FileSizeLimits & {
    byExtension?: Partial<Record<Extension, FileSizeLimits>>;
  },
  options?: AdapterFileSizeOptions<Extension>,
  partialLimit?:
    | AdmissionPartialLimit
    | ((
        ctx: AssessContext,
        extension?: Extension,
      ) => AdmissionPartialLimit | undefined),
  mimeExtensions: Readonly<Record<string, Extension>> = {},
  selectExtension?: (
    meta: Pick<AssessContext, "fileName" | "mimeType" | "fileType">,
  ) => Extension | undefined,
) => {
  const supported = new Set<string>(extensions);
  const overrides = new Map<string, FileSizeLimits>();
  for (const [key, value] of Object.entries(options?.byExtension ?? {})) {
    const extension = key.toLowerCase().replace(/^\./, "");
    if (!supported.has(extension))
      throw new TypeError(`Unsupported file size extension: ${key}`);
    overrides.set(extension, { ...(value as FileSizeLimits) });
  }
  const general = mergeLimits(defaults, options);
  const resolved = new Map(
    extensions.map((extension) => [
      extension,
      mergeLimits(
        defaults,
        defaults.byExtension?.[extension],
        options,
        overrides.get(extension),
      ),
    ]),
  );
  const extensionFor = (
    meta: Pick<AssessContext, "fileName" | "mimeType" | "fileType">,
  ): Extension | undefined => {
    if (selectExtension) return selectExtension(meta);
    const baseName = meta.fileName?.split(/[\\/]/).at(-1)?.toLowerCase() ?? "";
    const extension = baseName.split(".").at(-1) ?? "";
    return (
      supported.has(extension)
        ? extension
        : supported.has(meta.fileType)
          ? meta.fileType
          : mimeExtensions[
              meta.mimeType?.split(";")[0]?.trim().toLowerCase() ?? ""
            ]
    ) as Extension | undefined;
  };
  const resolve = (
    meta: Pick<AssessContext, "fileName" | "mimeType" | "fileType">,
  ) => {
    const extension = extensionFor(meta);
    return (extension && resolved.get(extension)) || general;
  };
  const assess = async (
    content: ResolvedContent,
    ctx: AssessContext,
  ): Promise<Admission> => {
    const policyContext = {
      ...ctx,
      fileType: content.source.fileType?.toLowerCase() ?? ctx.fileType,
    };
    const partial =
      typeof partialLimit === "function"
        ? partialLimit(ctx, extensionFor(policyContext))
        : partialLimit;
    const limits = resolve(policyContext);
    let size = ctx.size;
    if (size === undefined) {
      // 按调用方阈值有界探测；不能用固定前缀长度替代其配置的完整预览范围。
      const probe =
        partial && typeof limits.hardBytes === "number"
          ? limits.hardBytes
          : typeof limits.softBytes === "number"
            ? limits.softBytes
            : limits.hardBytes;
      if (typeof probe === "number") {
        if (!partial) content.setReadLimit(limits.hardBytes ?? false);
        const head = await content.getHeadBytes(probe + 1);
        size = Math.max(
          (await content.getMeta()).fileSize ?? 0,
          head.byteLength,
        );
      }
    }
    if (
      typeof limits.hardBytes === "number" &&
      size !== undefined &&
      size > limits.hardBytes
    ) {
      return partial
        ? { mode: "partial", limit: partial }
        : { mode: "download", reason: "oversized" };
    }
    if (
      typeof limits.softBytes === "number" &&
      size !== undefined &&
      size > limits.softBytes
    ) {
      content.setReadLimit(limits.hardBytes ?? false);
      return { mode: "confirm", reason: "oversized" };
    }
    content.setReadLimit(limits.hardBytes ?? false);
    return { mode: "full" };
  };
  return { assess, resolve, extensionFor };
};
