/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ElementContent } from "hast";

export const asArray = <T>(value: T | T[]): T[] =>
  Array.isArray(value) ? value : [value];

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const getBuffer = () =>
  (
    globalThis as typeof globalThis & {
      Buffer?: {
        from: (
          value: string | Uint8Array,
          encoding?: string,
        ) => {
          toString: (encoding?: string) => string;
        };
      };
    }
  ).Buffer;

const bytesToBinary = (bytes: Uint8Array) => {
  let result = "";
  const chunkSize = 0x8000;

  for (let index = 0; index < bytes.length; index += chunkSize) {
    const chunk = Array.from(bytes.subarray(index, index + chunkSize));
    result += String.fromCharCode.apply(null, chunk);
  }

  return result;
};

const binaryToBytes = (binary: string) =>
  Uint8Array.from(binary, (character) => character.charCodeAt(0));

export const decodeBase64 = (value: string) => {
  if (typeof globalThis.atob === "function") {
    return textDecoder.decode(binaryToBytes(globalThis.atob(value)));
  }

  const Buffer = getBuffer();
  if (Buffer) {
    return Buffer.from(value, "base64").toString("utf8");
  }

  throw new Error("Base64 decode is not available in this environment.");
};

export const encodeBase64 = (value: string) => {
  const bytes = textEncoder.encode(value);

  if (typeof globalThis.btoa === "function") {
    return globalThis.btoa(bytesToBinary(bytes));
  }

  const Buffer = getBuffer();
  if (Buffer) {
    return Buffer.from(bytes).toString("base64");
  }

  throw new Error("Base64 encode is not available in this environment.");
};

export const DEFAULT_LINK_PROTOCOLS = ["http", "https", "mailto", "tel"];

/** 即使调用方声明也不允许用于链接的协议。 */
const BLOCKED_LINK_PROTOCOLS = ["javascript", "vbscript", "data"];

const normalizeProtocol = (value: string) =>
  value.trim().toLowerCase().replace(/:$/, "");

/**
 * 合并默认协议与调用方额外声明的协议，统一为不带冒号的小写名称。
 * `javascript:`、`vbscript:` 和 `data:` 始终排除。
 */
export const resolveLinkProtocols = (protocols?: readonly string[]) => {
  const resolved = new Set(DEFAULT_LINK_PROTOCOLS);
  protocols?.forEach((protocol) => {
    const value = normalizeProtocol(protocol);
    if (value && !BLOCKED_LINK_PROTOCOLS.includes(value)) {
      resolved.add(value);
    }
  });
  return [...resolved];
};

const protocolCache = new WeakMap<readonly string[], Set<string>>();
const defaultProtocolSet = new Set(DEFAULT_LINK_PROTOCOLS);

const getAllowedProtocols = (allowedProtocols?: readonly string[]) => {
  if (!allowedProtocols) {
    return defaultProtocolSet;
  }

  const cached = protocolCache.get(allowedProtocols);
  if (cached) {
    return cached;
  }

  const resolved = new Set(resolveLinkProtocols(allowedProtocols));
  protocolCache.set(allowedProtocols, resolved);
  return resolved;
};

export const isSafeUrl = (
  value?: string | null,
  allowedProtocols?: readonly string[],
) => {
  if (!value) {
    return false;
  }

  if (value.startsWith("/") || value.startsWith("#")) {
    return true;
  }

  try {
    const parsed = new URL(value);
    return getAllowedProtocols(allowedProtocols).has(
      parsed.protocol.replace(/:$/, ""),
    );
  } catch {
    return false;
  }
};

export const serializeHastNode = (
  node: ElementContent | ElementContent[],
): string => {
  const list = Array.isArray(node) ? node : [node];

  return list
    .map((item) => {
      if (item.type === "text") {
        return item.value;
      }

      if (item.type !== "element") {
        return "";
      }

      const attrs = Object.entries(item.properties ?? {})
        .map(([key, value]) => {
          if (value === null || value === undefined || value === false) {
            return "";
          }

          if (value === true) {
            return ` ${key}`;
          }

          const content = Array.isArray(value)
            ? value.join(" ")
            : String(value);
          return ` ${key}="${content.replaceAll('"', "&quot;")}"`;
        })
        .join("");

      return `<${item.tagName}${attrs}>${serializeHastNode(
        item.children,
      )}</${item.tagName}>`;
    })
    .join("");
};

export const replaceBetween = (
  source: string,
  start: number,
  end: number,
  nextValue: string,
) => `${source.slice(0, start)}${nextValue}${source.slice(end)}`;
