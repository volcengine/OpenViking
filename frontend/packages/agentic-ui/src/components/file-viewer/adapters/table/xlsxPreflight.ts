/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { TABLE_RUNTIME_LIMITS, type TableRuntimeLimits } from "./runtime-limits";
import {
  ZipPreflightError,
  readZipCentralDirectory,
  type ZipCentralDirectoryEntry,
} from "./zipCentralDirectory";

const COMPRESSION_STORE = 0;
const COMPRESSION_DEFLATE = 8;
const INFLATE_INPUT_CHUNK_BYTES = 16 * 1024;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_FILE_HEADER_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const UTF8_FLAG = 0x0800;

export type SpreadsheetDownloadReason =
  | "corrupt-or-unsupported-spreadsheet"
  | "encrypted-spreadsheet"
  | "spreadsheet-security-limit";

const throwDownload = (
  message: string,
  downloadReason: SpreadsheetDownloadReason,
): never => {
  throw Object.assign(new Error(message), { downloadReason });
};

const mapZipPreflightError = (error: unknown): never => {
  if (error instanceof ZipPreflightError) {
    throwDownload(
      error.message,
      error.code === "unsafe-entry"
        ? "spreadsheet-security-limit"
        : "corrupt-or-unsupported-spreadsheet",
    );
  }

  throw error;
};

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

const computeCrc32 = (bytes: Uint8Array): number => {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const concatChunks = (chunks: Uint8Array[], totalBytes: number): Uint8Array => {
  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
};

const inflateRawWithBudget = async (
  compressed: Uint8Array,
  options: {
    expectedSize: number;
    maxEntryBytes: number;
    remainingTotalBytes: number;
  },
): Promise<Uint8Array> => {
  if (typeof DecompressionStream === "undefined") {
    throwDownload(
      "DecompressionStream is unavailable in this runtime",
      "corrupt-or-unsupported-spreadsheet",
    );
  }

  const stream = new DecompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let actualBytes = 0;
  let limitError: Error | undefined;
  let aborted = false;

  const stopStream = () => {
    if (aborted) return;
    aborted = true;
    void reader.cancel().catch(() => undefined);
    void writer.abort().catch(() => undefined);
  };

  const writeAll = (async () => {
    try {
      for (
        let offset = 0;
        offset < compressed.byteLength;
        offset += INFLATE_INPUT_CHUNK_BYTES
      ) {
        if (aborted) return;
        const slice = compressed.subarray(
          offset,
          Math.min(offset + INFLATE_INPUT_CHUNK_BYTES, compressed.byteLength),
        );
        await writer.write(slice as Uint8Array<ArrayBuffer>);
      }
      if (!aborted) {
        await writer.close();
      }
    } catch (error) {
      if (!aborted) {
        throw error;
      }
    }
  })();

  const readAll = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        actualBytes += value.byteLength;
        if (
          actualBytes > options.maxEntryBytes ||
          actualBytes > options.remainingTotalBytes ||
          actualBytes > options.expectedSize
        ) {
          limitError = Object.assign(
            new Error("Actual decompressed ZIP entry exceeded budget"),
            { downloadReason: "spreadsheet-security-limit" as const },
          );
          stopStream();
          throw limitError;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  })();

  const [readResult, writeResult] = await Promise.allSettled([
    readAll,
    writeAll,
  ]);
  if (limitError) {
    throw limitError;
  }
  if (readResult.status === "rejected") {
    throwDownload(
      readResult.reason instanceof Error
        ? readResult.reason.message
        : "Corrupt or truncated deflate stream",
      "corrupt-or-unsupported-spreadsheet",
    );
  }
  if (writeResult.status === "rejected") {
    throwDownload(
      writeResult.reason instanceof Error
        ? writeResult.reason.message
        : "Corrupt or truncated deflate stream",
      "corrupt-or-unsupported-spreadsheet",
    );
  }

  if (actualBytes !== options.expectedSize) {
    throwDownload(
      "Actual decompressed ZIP entry size does not match header",
      "corrupt-or-unsupported-spreadsheet",
    );
  }

  return concatChunks(chunks, actualBytes);
};

interface InflatedZipEntry {
  crc32: number;
  data: Uint8Array;
  nameBytes: Uint8Array;
}

const buildStoreZip = (entries: InflatedZipEntry[]): Uint8Array => {
  let localSectionBytes = 0;
  let centralDirectoryBytes = 0;
  for (const entry of entries) {
    localSectionBytes += 30 + entry.nameBytes.byteLength + entry.data.byteLength;
    centralDirectoryBytes += 46 + entry.nameBytes.byteLength;
  }

  const totalBytes = localSectionBytes + centralDirectoryBytes + 22;
  const output = new Uint8Array(totalBytes);
  const view = new DataView(output.buffer);
  const localOffsets: number[] = [];

  let cursor = 0;
  for (const entry of entries) {
    localOffsets.push(cursor);
    view.setUint32(cursor, LOCAL_FILE_HEADER_SIGNATURE, true);
    view.setUint16(cursor + 4, 20, true);
    view.setUint16(cursor + 6, UTF8_FLAG, true);
    view.setUint16(cursor + 8, COMPRESSION_STORE, true);
    view.setUint16(cursor + 10, 0, true);
    view.setUint16(cursor + 12, 0, true);
    view.setUint32(cursor + 14, entry.crc32, true);
    view.setUint32(cursor + 18, entry.data.byteLength, true);
    view.setUint32(cursor + 22, entry.data.byteLength, true);
    view.setUint16(cursor + 26, entry.nameBytes.byteLength, true);
    view.setUint16(cursor + 28, 0, true);
    cursor += 30;
    output.set(entry.nameBytes, cursor);
    cursor += entry.nameBytes.byteLength;
    output.set(entry.data, cursor);
    cursor += entry.data.byteLength;
  }

  const centralDirectoryOffset = cursor;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    view.setUint32(cursor, CENTRAL_FILE_HEADER_SIGNATURE, true);
    view.setUint16(cursor + 4, 20, true);
    view.setUint16(cursor + 6, 20, true);
    view.setUint16(cursor + 8, UTF8_FLAG, true);
    view.setUint16(cursor + 10, COMPRESSION_STORE, true);
    view.setUint16(cursor + 12, 0, true);
    view.setUint16(cursor + 14, 0, true);
    view.setUint32(cursor + 16, entry.crc32, true);
    view.setUint32(cursor + 20, entry.data.byteLength, true);
    view.setUint32(cursor + 24, entry.data.byteLength, true);
    view.setUint16(cursor + 28, entry.nameBytes.byteLength, true);
    view.setUint16(cursor + 30, 0, true);
    view.setUint16(cursor + 32, 0, true);
    view.setUint16(cursor + 34, 0, true);
    view.setUint16(cursor + 36, 0, true);
    view.setUint32(cursor + 38, 0, true);
    view.setUint32(cursor + 42, localOffsets[i], true);
    cursor += 46;
    output.set(entry.nameBytes, cursor);
    cursor += entry.nameBytes.byteLength;
  }

  view.setUint32(cursor, EOCD_SIGNATURE, true);
  view.setUint16(cursor + 4, 0, true);
  view.setUint16(cursor + 6, 0, true);
  view.setUint16(cursor + 8, entries.length, true);
  view.setUint16(cursor + 10, entries.length, true);
  view.setUint32(cursor + 12, centralDirectoryBytes, true);
  view.setUint32(cursor + 16, centralDirectoryOffset, true);
  view.setUint16(cursor + 20, 0, true);

  return output;
};

export const validateXlsxZip = (
  buffer: ArrayBuffer,
  limits: TableRuntimeLimits = TABLE_RUNTIME_LIMITS,
): ZipCentralDirectoryEntry[] => {
  const entries = (() => {
    try {
      return readZipCentralDirectory(new Uint8Array(buffer));
    } catch (error) {
      return mapZipPreflightError(error);
    }
  })();

  if (entries.length > limits.zipMaxEntries) {
    throwDownload("ZIP entries exceeded", "spreadsheet-security-limit");
  }

  let totalCompressed = 0;
  let totalUncompressed = 0;
  const entryNames = new Set<string>();
  const requiredEntries = new Set([
    "[Content_Types].xml",
    "_rels/.rels",
    "xl/workbook.xml",
  ]);

  for (const entry of entries) {
    if (entry.encrypted) {
      throwDownload("Encrypted spreadsheet", "encrypted-spreadsheet");
    }

    if (entryNames.has(entry.normalizedName)) {
      throwDownload("Duplicate entry", "spreadsheet-security-limit");
    }
    entryNames.add(entry.normalizedName);
    requiredEntries.delete(entry.normalizedName);

    if (entry.normalizedName === "EncryptionInfo") {
      throwDownload("Encrypted spreadsheet", "encrypted-spreadsheet");
    }
    if (entry.normalizedName === "EncryptedPackage") {
      throwDownload("Encrypted spreadsheet", "encrypted-spreadsheet");
    }

    if (entry.uncompressedSize > limits.zipMaxEntryBytes) {
      throwDownload("Entry too large", "spreadsheet-security-limit");
    }
    if (
      entry.normalizedName === "xl/sharedStrings.xml" &&
      entry.uncompressedSize > limits.maxSharedStringBytes
    ) {
      throwDownload(
        "Shared string table too large",
        "spreadsheet-security-limit",
      );
    }

    totalCompressed += entry.compressedSize;
    totalUncompressed += entry.uncompressedSize;

    if (totalUncompressed > limits.zipMaxTotalBytes) {
      throwDownload("Total too large", "spreadsheet-security-limit");
    }
  }

  if (requiredEntries.size > 0) {
    throwDownload(
      "Missing required XLSX entry",
      "corrupt-or-unsupported-spreadsheet",
    );
  }

  const compressionRatio =
    totalCompressed > 0
      ? totalUncompressed / totalCompressed
      : totalUncompressed > 0
        ? Number.POSITIVE_INFINITY
        : 0;
  if (compressionRatio > limits.zipMaxCompressionRatio) {
    throwDownload("Compression ratio", "spreadsheet-security-limit");
  }

  return entries;
};

/**
 * 核验 ZIP 中央目录与本地文件头边界，使用强制计量的流式解压器校验每个条目的
 * 实际解压字节数与 CRC32，并重建为无压缩 Store ZIP 供 SheetJS 安全读取。
 */
export const extractAndRebuildSafeXlsxZip = async (
  buffer: ArrayBuffer,
  limits: TableRuntimeLimits = TABLE_RUNTIME_LIMITS,
): Promise<Uint8Array> => {
  const entries = validateXlsxZip(buffer, limits);
  const bytes = new Uint8Array(buffer);
  const encoder = new TextEncoder();
  const rebuilt: InflatedZipEntry[] = [];
  let actualTotalUncompressed = 0;
  let totalCompressed = 0;

  for (const entry of entries) {
    totalCompressed += entry.compressedSize;
    const compressedSlice = bytes.subarray(entry.dataOffset, entry.dataEnd);
    let data: Uint8Array;

    if (entry.compressionMethod === COMPRESSION_STORE) {
      if (compressedSlice.byteLength !== entry.uncompressedSize) {
        throwDownload(
          "Stored ZIP entry size mismatch",
          "corrupt-or-unsupported-spreadsheet",
        );
      }
      if (
        compressedSlice.byteLength > limits.zipMaxEntryBytes ||
        actualTotalUncompressed + compressedSlice.byteLength >
          limits.zipMaxTotalBytes
      ) {
        throwDownload("Total too large", "spreadsheet-security-limit");
      }
      data = compressedSlice;
    } else if (entry.compressionMethod === COMPRESSION_DEFLATE) {
      data = await inflateRawWithBudget(compressedSlice, {
        expectedSize: entry.uncompressedSize,
        maxEntryBytes: limits.zipMaxEntryBytes,
        remainingTotalBytes: limits.zipMaxTotalBytes - actualTotalUncompressed,
      });
    } else {
      throw Object.assign(
        new Error(`Unsupported ZIP compression method: ${entry.compressionMethod}`),
        { downloadReason: "corrupt-or-unsupported-spreadsheet" as const },
      );
    }

    if (
      entry.normalizedName === "xl/sharedStrings.xml" &&
      data.byteLength > limits.maxSharedStringBytes
    ) {
      throwDownload(
        "Shared string table too large",
        "spreadsheet-security-limit",
      );
    }

    const actualCrc32 = computeCrc32(data);
    if (actualCrc32 !== entry.crc32) {
      throwDownload(
        "ZIP entry CRC32 verification failed",
        "corrupt-or-unsupported-spreadsheet",
      );
    }

    actualTotalUncompressed += data.byteLength;
    rebuilt.push({
      crc32: actualCrc32,
      data,
      nameBytes: encoder.encode(entry.normalizedName),
    });
  }

  const actualCompressionRatio =
    totalCompressed > 0
      ? actualTotalUncompressed / totalCompressed
      : actualTotalUncompressed > 0
        ? Number.POSITIVE_INFINITY
        : 0;
  if (actualCompressionRatio > limits.zipMaxCompressionRatio) {
    throwDownload("Compression ratio", "spreadsheet-security-limit");
  }

  return buildStoreZip(rebuilt);
};
