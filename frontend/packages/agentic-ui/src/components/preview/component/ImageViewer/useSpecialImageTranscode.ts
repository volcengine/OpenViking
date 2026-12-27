/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/* eslint-disable @typescript-eslint/no-unused-vars */
/** biome-ignore-all lint/correctness/useExhaustiveDependencies: refs are used to avoid stale async state */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertHeicToJpeg } from "../../../../utils/heic";
import { covertNotPreviewableUrl } from "../../../../utils/upload";

export const SpecailImageSuffixes = [
  ".heic",
  ".heif",
  ".tif",
  ".tiff",
  ".exif",
];

export function shouldConvertByUrl(url: string): boolean {
  try {
    const u = new URL(url);
    const pathname = (u.pathname || "").toLowerCase();
    return SpecailImageSuffixes.some((suffix) => pathname.endsWith(suffix));
  } catch (_) {
    return false;
  }
}

export async function resolveDisplaySrc(url: string): Promise<string> {
  if (!shouldConvertByUrl(url)) {
    return url;
  }

  return await covertNotPreviewableUrl(url);
}

export function shouldConvertByFile(file?: File): boolean {
  if (!file) {
    return false;
  }

  const name = (file.name || "").toLowerCase();
  const ext = name.split(".").pop() || "";
  const mime = (file.type || "").toLowerCase();

  if (["heic", "heif", "tif", "tiff", "exif"].includes(ext)) {
    return true;
  }

  return (
    mime.includes("heic") ||
    mime.includes("heif") ||
    mime.includes("image/tiff") ||
    mime.includes("tiff") ||
    mime.includes("image/exif")
  );
}

export async function resolveDisplaySrcFromFile(
  file: File,
  fallbackUrl?: string,
) {
  if (!shouldConvertByFile(file)) {
    return fallbackUrl || URL.createObjectURL(file);
  }

  const convertedUrl = await convertHeicToJpeg(file);
  return convertedUrl || fallbackUrl || URL.createObjectURL(file);
}

function revokeIfBlob(url?: string) {
  if (!url || !url.startsWith("blob:")) {
    return;
  }
  try {
    URL.revokeObjectURL(url);
  } catch (_) {
    console.error("revokeObjectURL failed:", _);
  }
}

export function useSpecialImageTranscode(params?: {
  srcList?: string[];
  autoConvert?: boolean;
}) {
  const srcList = useMemo(
    () => (params?.srcList ?? []).filter(Boolean),
    [params?.srcList],
  );
  const autoConvert = params?.autoConvert ?? true;

  const [displayList, setDisplayList] = useState<string[]>(srcList);
  const objectUrlsRef = useRef<string[]>([]);

  const resolveDisplaySrcFromFile = useCallback(
    async (file: File, fallbackUrl?: string) => {
      if (!shouldConvertByFile(file)) {
        return fallbackUrl || URL.createObjectURL(file);
      }

      const convertedUrl = await convertHeicToJpeg(file);
      return convertedUrl || fallbackUrl || URL.createObjectURL(file);
    },
    [],
  );

  const srcKey = useMemo(() => srcList.join("|"), [srcList]);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      if (!autoConvert || srcList.length === 0) {
        objectUrlsRef.current.forEach(revokeIfBlob);
        objectUrlsRef.current = [];
        setDisplayList(srcList);
        return;
      }

      const results = await Promise.all(srcList.map(resolveDisplaySrc));
      const createdSet = new Set<string>();
      srcList.forEach((src, i) => {
        if (shouldConvertByUrl(src)) {
          const u = results[i];
          if (u?.startsWith("blob:")) {
            createdSet.add(u);
          }
        }
      });

      if (cancelled) {
        createdSet.forEach(revokeIfBlob);
        return;
      }

      objectUrlsRef.current.forEach(revokeIfBlob);
      objectUrlsRef.current = Array.from(createdSet);
      setDisplayList(results);
    })();

    return () => {
      cancelled = true;
      objectUrlsRef.current.forEach(revokeIfBlob);
      objectUrlsRef.current = [];
    };
  }, [autoConvert, srcKey]);

  return useMemo(
    () => ({
      displayList,
      resolveDisplaySrcFromFile,
    }),
    [displayList, resolveDisplaySrcFromFile],
  );
}
