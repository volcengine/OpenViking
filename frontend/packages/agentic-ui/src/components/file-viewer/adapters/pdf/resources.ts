/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { FontEntry, FontFallbackConfig } from "@embedpdf/engines";
import { FontCharset } from "@embedpdf/models";

export const PDFIUM_WASM_URL = new URL("./assets/pdfium.wasm", import.meta.url)
  .href;

export const LOCAL_FONT_FALLBACK: FontFallbackConfig = {
  defaultFont: new URL(
    "./assets/fonts/latin/NotoSans-Regular.ttf",
    import.meta.url,
  ).href,
  fonts: {
    [FontCharset.ANSI]: new URL(
      "./assets/fonts/latin/NotoSans-Regular.ttf",
      import.meta.url,
    ).href,
    [FontCharset.DEFAULT]: new URL(
      "./assets/fonts/latin/NotoSans-Regular.ttf",
      import.meta.url,
    ).href,
    [FontCharset.GREEK]: new URL(
      "./assets/fonts/latin/NotoSans-Regular.ttf",
      import.meta.url,
    ).href,
    [FontCharset.VIETNAMESE]: new URL(
      "./assets/fonts/latin/NotoSans-Regular.ttf",
      import.meta.url,
    ).href,
    [FontCharset.CYRILLIC]: new URL(
      "./assets/fonts/latin/NotoSans-Regular.ttf",
      import.meta.url,
    ).href,
    [FontCharset.EASTERNEUROPEAN]: new URL(
      "./assets/fonts/latin/NotoSans-Regular.ttf",
      import.meta.url,
    ).href,
    [FontCharset.GB2312]: new URL(
      "./assets/fonts/sc/NotoSansHans-Regular.otf",
      import.meta.url,
    ).href,
    [FontCharset.CHINESEBIG5]: new URL(
      "./assets/fonts/tc/NotoSansHant-Regular.otf",
      import.meta.url,
    ).href,
    [FontCharset.SHIFTJIS]: new URL(
      "./assets/fonts/jp/NotoSansJP-Regular.otf",
      import.meta.url,
    ).href,
    [FontCharset.HANGEUL]: new URL(
      "./assets/fonts/kr/NotoSansKR-Regular.otf",
      import.meta.url,
    ).href,
    [FontCharset.ARABIC]: new URL(
      "./assets/fonts/arabic/NotoNaskhArabic-Regular.ttf",
      import.meta.url,
    ).href,
    [FontCharset.HEBREW]: new URL(
      "./assets/fonts/hebrew/NotoSansHebrew-Regular.ttf",
      import.meta.url,
    ).href,
  },
};

export const PDFIUM_ENGINE_CONFIG = {
  encoderPoolSize: 2,
  fontFallback: LOCAL_FONT_FALLBACK,
  wasmUrl: PDFIUM_WASM_URL,
} as const;

const resolveFontEntry = (
  entry: FontEntry | undefined,
  baseUrl: string,
): FontEntry | undefined => {
  if (typeof entry === "string") return new URL(entry, baseUrl).href;
  if (Array.isArray(entry)) {
    return entry.map((variant) => ({
      ...variant,
      url: new URL(variant.url, baseUrl).href,
    }));
  }
  if (entry) return { ...entry, url: new URL(entry.url, baseUrl).href };
  return undefined;
};

export const resolvePdfiumEngineConfig = (baseUrl: string) => ({
  ...PDFIUM_ENGINE_CONFIG,
  fontFallback: {
    ...PDFIUM_ENGINE_CONFIG.fontFallback,
    defaultFont: resolveFontEntry(
      PDFIUM_ENGINE_CONFIG.fontFallback.defaultFont,
      baseUrl,
    ),
    fonts: Object.fromEntries(
      Object.entries(PDFIUM_ENGINE_CONFIG.fontFallback.fonts).map(
        ([charset, entry]) => [
          charset,
          resolveFontEntry(entry as FontEntry, baseUrl),
        ],
      ),
    ),
  },
  wasmUrl: new URL(PDFIUM_ENGINE_CONFIG.wasmUrl, baseUrl).href,
});
