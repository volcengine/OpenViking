/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
export const computeDiffRevision = async (rawText: string) => {
  const bytes = new TextEncoder().encode(rawText);
  let digest: Uint8Array;
  try {
    if (!globalThis.crypto?.subtle)
      throw new Error("Native digest unavailable");
    digest = new Uint8Array(
      await globalThis.crypto.subtle.digest("SHA-256", bytes),
    );
  } catch {
    const { sha256 } = await import("@noble/hashes/sha2.js");
    digest = sha256(bytes);
  }
  const hex = Array.from(digest, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `diff-text-v1:sha256:${hex}`;
};
