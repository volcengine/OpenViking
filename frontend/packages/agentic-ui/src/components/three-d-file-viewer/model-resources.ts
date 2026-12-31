/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { LoadingManager } from "three";
import type {
  Supported3DFileFormat,
  ThreeDFileSource,
  ThreeDResourcePolicy,
} from "./types";
import type { ModelLoadPhase } from "./model-loading";
const supportedFormats = new Set<Supported3DFileFormat>([
  "gltf",
  "glb",
  "obj",
  "fbx",
  "step",
]);

const safeDecode = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const cleanPath = (value: string) =>
  safeDecode(value.split("#")[0].split("?")[0]).replace(/\\/g, "/");

const basename = (value: string) => cleanPath(value).split("/").pop() ?? "";

const isInlineResourceUrl = (value: string) => /^(?:blob:|data:)/i.test(value);

export const get3DFileFormat = (
  source: ThreeDFileSource,
  explicitFormat?: Supported3DFileFormat,
): Supported3DFileFormat => {
  if (explicitFormat) {
    if (supportedFormats.has(explicitFormat)) {
      return explicitFormat;
    }
    throw new Error(`不支持的 3D 文件格式：${String(explicitFormat)}`);
  }

  const name =
    typeof source === "string"
      ? source
      : "name" in source
        ? String(source.name)
        : "";
  const extension = cleanPath(name).split(".").pop()?.toLowerCase();
  if (extension === "stp") return "step";
  if (extension && supportedFormats.has(extension as Supported3DFileFormat)) {
    return extension as Supported3DFileFormat;
  }

  throw new Error(
    "无法识别 3D 文件格式，请通过 format 指定 gltf、glb、obj、fbx 或 step。",
  );
};

interface LocalSourceContext {
  url: string;
  manager: LoadingManager;
  revoke: () => void;
  findResource: (extension: string) => string | undefined;
}

interface LocalResourceMap {
  compatible: Map<string, string>;
  exact: Map<string, string>;
  basename: Map<string, string>;
  ambiguousBasenames: Set<string>;
}

const isLocalResourceMap = (
  value: ReadonlyMap<string, string> | LocalResourceMap,
): value is LocalResourceMap => "compatible" in value;

export const resolveLocalResourceUrl = (
  requestedUrl: string,
  fileMap: ReadonlyMap<string, string> | LocalResourceMap,
  resourcePolicy: ThreeDResourcePolicy = "allow-external",
) => {
  const normalized = cleanPath(requestedUrl).replace(/^\.\//, "").toLowerCase();
  if (!isLocalResourceMap(fileMap)) {
    const matchedUrl =
      fileMap.get(normalized) ?? fileMap.get(basename(normalized));
    if (matchedUrl || resourcePolicy === "allow-external") {
      return matchedUrl ?? requestedUrl;
    }
    if (isInlineResourceUrl(requestedUrl)) {
      return requestedUrl;
    }
    throw new Error(`缺少 3D 伴随资源：${requestedUrl}`);
  }
  const basenameKey = basename(normalized);
  const exactUrl = fileMap.exact.get(normalized);
  const basenameUrl = fileMap.basename.get(basenameKey);
  const matchedUrl = exactUrl ?? basenameUrl;
  if (resourcePolicy === "allow-external") {
    return matchedUrl ?? requestedUrl;
  }
  if (matchedUrl) {
    if (!exactUrl && fileMap.ambiguousBasenames.has(basenameKey)) {
      throw new Error(`3D 伴随资源 basename 存在歧义：${basenameKey}`);
    }
    return matchedUrl;
  }
  if (isInlineResourceUrl(requestedUrl)) {
    return requestedUrl;
  }
  throw new Error(`缺少 3D 伴随资源：${requestedUrl}`);
};

const addResource = (fileMap: LocalResourceMap, key: string, url: string) => {
  const normalizedName = cleanPath(key).toLowerCase();
  const basenameKey = basename(normalizedName);
  fileMap.compatible.set(normalizedName, url);
  fileMap.compatible.set(basenameKey, url);
  fileMap.exact.set(normalizedName, url);
  const existingBasenameUrl = fileMap.basename.get(basenameKey);
  if (existingBasenameUrl && existingBasenameUrl !== url) {
    fileMap.ambiguousBasenames.add(basenameKey);
  }
  fileMap.basename.set(basenameKey, url);
};

export const createSourceContext = (
  source: ThreeDFileSource,
  resources: readonly File[],
  resourcePolicy: ThreeDResourcePolicy,
): LocalSourceContext => {
  const manager = new LoadingManager();
  const objectUrls: string[] = [];
  const localObjectUrls = new Set<string>();
  const files = typeof source === "string" ? resources : [source, ...resources];
  const fileMap: LocalResourceMap = {
    compatible: new Map(),
    exact: new Map(),
    basename: new Map(),
    ambiguousBasenames: new Set(),
  };
  let primaryUrl = typeof source === "string" ? source : "";

  files.forEach((file, index) => {
    const url = URL.createObjectURL(file);
    objectUrls.push(url);
    localObjectUrls.add(url);
    if (typeof source !== "string" && index === 0) {
      primaryUrl = url;
    }
    if ("name" in file) {
      addResource(fileMap, String(file.name), url);
    }
  });

  // GLTF/MTL loaders can resolve `texture.png` against a blob base first,
  // producing `blob:.../texture.png`. Always try the local basename before
  // accepting an already absolute URL.
  manager.setURLModifier((requestedUrl) => {
    // The primary model and each provided companion are already local blob
    // URLs created here; three.js routes even the main resource URL through
    // this modifier, so pass it through instead of treating it as missing.
    if (localObjectUrls.has(requestedUrl)) {
      return requestedUrl;
    }
    return resolveLocalResourceUrl(requestedUrl, fileMap, resourcePolicy);
  });

  return {
    url: primaryUrl,
    manager,
    revoke: () => objectUrls.forEach((url) => URL.revokeObjectURL(url)),
    findResource: (extension) => {
      const suffix = `.${extension.toLowerCase()}`;
      let matchedUrl: string | undefined;
      fileMap.compatible.forEach((url, name) => {
        if (!matchedUrl && name.endsWith(suffix)) {
          matchedUrl = url;
        }
      });
      return matchedUrl;
    },
  };
};

export const loadWithProgress = <T>(
  loader: {
    load: (
      url: string,
      onLoad: (value: T) => void,
      onProgress: (event: ProgressEvent) => void,
      onError: (error: unknown) => void,
    ) => void;
  },
  url: string,
  onProgress?: (progress: number) => void,
  onPhase?: (phase: ModelLoadPhase) => void,
) =>
  new Promise<T>((resolve, reject) => {
    loader.load(
      url,
      (value) => {
        onPhase?.("preparing");
        resolve(value);
      },
      (event) => {
        const progress =
          event.total > 0 ? (event.loaded / event.total) * 100 : 0;
        onProgress?.(Math.min(100, Math.max(0, progress)));
        if (progress >= 100) onPhase?.("parsing");
      },
      reject,
    );
  });
