/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_FILE_HEADER_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const DATA_DESCRIPTOR_SIGNATURE = 0x08074b50;
const EOCD_MIN_SIZE = 22;
const CENTRAL_FILE_HEADER_MIN_SIZE = 46;
const LOCAL_FILE_HEADER_MIN_SIZE = 30;
const MAX_COMMENT_LENGTH = 0xffff;
const ZIP64_UINT16_SENTINEL = 0xffff;
const ZIP64_UINT32_SENTINEL = 0xffffffff;
const ENCRYPTED_FLAG = 0x0001;
const DATA_DESCRIPTOR_FLAG = 0x0008;
const UTF8_FLAG = 0x0800;
const COMPRESSION_STORE = 0;
const COMPRESSION_DEFLATE = 8;

export type ZipPreflightErrorCode =
  | "invalid-zip"
  | "unsafe-entry"
  | "unsupported-zip";

export class ZipPreflightError extends Error {
  readonly code: ZipPreflightErrorCode;

  constructor(code: ZipPreflightErrorCode, message: string) {
    super(message);
    this.name = "ZipPreflightError";
    this.code = code;
  }
}

export interface ZipCentralDirectoryEntry {
  compressedSize: number;
  compressionMethod: number;
  crc32: number;
  dataEnd: number;
  dataOffset: number;
  encrypted: boolean;
  generalPurposeBitFlag: number;
  localHeaderOffset: number;
  name: string;
  normalizedName: string;
  recordEnd: number;
  uncompressedSize: number;
}

interface EndOfCentralDirectory {
  centralDirectoryOffset: number;
  centralDirectorySize: number;
  entryCount: number;
  offset: number;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

const readUint16 = (view: DataView, offset: number) =>
  view.getUint16(offset, true);

const readUint32 = (view: DataView, offset: number) =>
  view.getUint32(offset, true);

const throwZip = (code: ZipPreflightErrorCode, message: string): never => {
  throw new ZipPreflightError(code, message);
};

export const normalizeZipEntryName = (name: string) =>
  name.replace(/\\/g, "/").replace(/\/+/g, "/");

export const assertSafeZipEntryName = (name: string): void => {
  const normalizedName = normalizeZipEntryName(name);

  if (
    normalizedName.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalizedName) ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(normalizedName) ||
    normalizedName.split("/").includes("..")
  ) {
    throwZip("unsafe-entry", `Unsafe ZIP entry path: ${name}`);
  }
};

const decodeEntryName = (bytes: Uint8Array, generalPurposeBitFlag: number) => {
  if ((generalPurposeBitFlag & UTF8_FLAG) !== 0) {
    return utf8Decoder.decode(bytes);
  }

  let result = "";
  for (const byte of bytes) {
    result += String.fromCharCode(byte);
  }
  return result;
};

const findEndOfCentralDirectory = (
  bytes: Uint8Array,
): EndOfCentralDirectory => {
  if (bytes.byteLength < EOCD_MIN_SIZE) {
    throwZip("invalid-zip", "ZIP file is too small");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minOffset = Math.max(
    0,
    bytes.byteLength - EOCD_MIN_SIZE - MAX_COMMENT_LENGTH,
  );

  for (
    let offset = bytes.byteLength - EOCD_MIN_SIZE;
    offset >= minOffset;
    offset -= 1
  ) {
    if (readUint32(view, offset) !== EOCD_SIGNATURE) {
      continue;
    }

    const commentLength = readUint16(view, offset + 20);
    if (offset + EOCD_MIN_SIZE + commentLength !== bytes.byteLength) {
      continue;
    }

    const diskNumber = readUint16(view, offset + 4);
    const centralDirectoryDiskNumber = readUint16(view, offset + 6);
    const entriesOnDisk = readUint16(view, offset + 8);
    const entryCount = readUint16(view, offset + 10);
    const centralDirectorySize = readUint32(view, offset + 12);
    const centralDirectoryOffset = readUint32(view, offset + 16);

    if (
      diskNumber !== 0 ||
      centralDirectoryDiskNumber !== 0 ||
      entriesOnDisk !== entryCount
    ) {
      throwZip("unsupported-zip", "Multi-disk ZIP archives are not supported");
    }

    const hasZip64Sentinel =
      entriesOnDisk === ZIP64_UINT16_SENTINEL ||
      entryCount === ZIP64_UINT16_SENTINEL ||
      centralDirectorySize === ZIP64_UINT32_SENTINEL ||
      centralDirectoryOffset === ZIP64_UINT32_SENTINEL;
    const hasZip64Locator =
      offset >= 20 && readUint32(view, offset - 20) === ZIP64_LOCATOR_SIGNATURE;

    if (hasZip64Sentinel || hasZip64Locator) {
      throwZip("unsupported-zip", "ZIP64 archives are not supported");
    }

    if (
      centralDirectoryOffset > bytes.byteLength ||
      centralDirectorySize > bytes.byteLength ||
      centralDirectoryOffset + centralDirectorySize > offset
    ) {
      throwZip("invalid-zip", "Invalid central directory bounds");
    }

    return {
      centralDirectoryOffset,
      centralDirectorySize,
      entryCount,
      offset,
    };
  }

  return throwZip("invalid-zip", "End of central directory record not found");
};

const verifyLocalFileHeader = (
  bytes: Uint8Array,
  view: DataView,
  centralDirectoryOffset: number,
  entry: {
    compressedSize: number;
    compressionMethod: number;
    crc32: number;
    encrypted: boolean;
    generalPurposeBitFlag: number;
    localHeaderOffset: number;
    name: string;
    uncompressedSize: number;
  },
): { dataEnd: number; dataOffset: number; encrypted: boolean; recordEnd: number } => {
  const { localHeaderOffset } = entry;
  if (
    localHeaderOffset + LOCAL_FILE_HEADER_MIN_SIZE > centralDirectoryOffset ||
    readUint32(view, localHeaderOffset) !== LOCAL_FILE_HEADER_SIGNATURE
  ) {
    throwZip("invalid-zip", "Invalid or out-of-bounds local file header");
  }

  const localFlags = readUint16(view, localHeaderOffset + 6);
  const localMethod = readUint16(view, localHeaderOffset + 8);
  const localCrc32 = readUint32(view, localHeaderOffset + 14);
  const localCompressedSize = readUint32(view, localHeaderOffset + 18);
  const localUncompressedSize = readUint32(view, localHeaderOffset + 22);
  const localNameLength = readUint16(view, localHeaderOffset + 26);
  const localExtraLength = readUint16(view, localHeaderOffset + 28);

  const encrypted = entry.encrypted || (localFlags & ENCRYPTED_FLAG) !== 0;

  if (localMethod !== entry.compressionMethod) {
    throwZip("invalid-zip", "Local file header compression method mismatch");
  }

  const nameOffset = localHeaderOffset + LOCAL_FILE_HEADER_MIN_SIZE;
  const dataOffset = nameOffset + localNameLength + localExtraLength;
  if (dataOffset > centralDirectoryOffset) {
    throwZip("invalid-zip", "Local file header exceeds central directory offset");
  }

  const localName = decodeEntryName(
    bytes.subarray(nameOffset, nameOffset + localNameLength),
    localFlags,
  );
  if (localName !== entry.name) {
    throwZip("invalid-zip", "Local file header entry name mismatch");
  }

  const dataEnd = dataOffset + entry.compressedSize;
  if (dataEnd > centralDirectoryOffset) {
    throwZip("invalid-zip", "Local entry compressed data exceeds archive bounds");
  }

  let recordEnd = dataEnd;
  const hasDataDescriptor = (localFlags & DATA_DESCRIPTOR_FLAG) !== 0;
  if (!hasDataDescriptor) {
    if (
      localCompressedSize !== entry.compressedSize ||
      localUncompressedSize !== entry.uncompressedSize ||
      localCrc32 !== entry.crc32
    ) {
      throwZip("invalid-zip", "Local file header metadata does not match central directory");
    }
  } else {
    if (
      (localCompressedSize !== 0 && localCompressedSize !== entry.compressedSize) ||
      (localUncompressedSize !== 0 && localUncompressedSize !== entry.uncompressedSize) ||
      (localCrc32 !== 0 && localCrc32 !== entry.crc32)
    ) {
      throwZip("invalid-zip", "Local file header data descriptor fields mismatch");
    }

    const matchesWithSignature =
      dataEnd + 16 <= centralDirectoryOffset &&
      readUint32(view, dataEnd) === DATA_DESCRIPTOR_SIGNATURE &&
      readUint32(view, dataEnd + 4) === entry.crc32 &&
      readUint32(view, dataEnd + 8) === entry.compressedSize &&
      readUint32(view, dataEnd + 12) === entry.uncompressedSize;
    const matchesWithoutSignature =
      !matchesWithSignature &&
      dataEnd + 12 <= centralDirectoryOffset &&
      readUint32(view, dataEnd) === entry.crc32 &&
      readUint32(view, dataEnd + 4) === entry.compressedSize &&
      readUint32(view, dataEnd + 8) === entry.uncompressedSize;

    if (matchesWithSignature) {
      recordEnd = dataEnd + 16;
    } else if (matchesWithoutSignature) {
      recordEnd = dataEnd + 12;
    } else {
      throwZip("invalid-zip", "Missing or mismatched ZIP data descriptor");
    }
  }

  return { dataEnd, dataOffset, encrypted, recordEnd };
};

export const readZipCentralDirectory = (
  bytes: Uint8Array,
): ZipCentralDirectoryEntry[] => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEndOfCentralDirectory(bytes);
  const centralDirectoryEnd =
    eocd.centralDirectoryOffset + eocd.centralDirectorySize;
  const entries: ZipCentralDirectoryEntry[] = [];
  let offset = eocd.centralDirectoryOffset;

  while (offset < centralDirectoryEnd) {
    if (offset + CENTRAL_FILE_HEADER_MIN_SIZE > centralDirectoryEnd) {
      throwZip("invalid-zip", "Truncated central file header");
    }
    if (readUint32(view, offset) !== CENTRAL_FILE_HEADER_SIGNATURE) {
      throwZip("invalid-zip", "Invalid central file header signature");
    }

    const generalPurposeBitFlag = readUint16(view, offset + 8);
    const compressionMethod = readUint16(view, offset + 10);
    const crc32 = readUint32(view, offset + 16);
    const compressedSize = readUint32(view, offset + 20);
    const uncompressedSize = readUint32(view, offset + 24);
    const fileNameLength = readUint16(view, offset + 28);
    const extraFieldLength = readUint16(view, offset + 30);
    const fileCommentLength = readUint16(view, offset + 32);
    const localHeaderOffset = readUint32(view, offset + 42);
    const nameOffset = offset + CENTRAL_FILE_HEADER_MIN_SIZE;
    const nextOffset =
      nameOffset + fileNameLength + extraFieldLength + fileCommentLength;

    if (nextOffset > centralDirectoryEnd) {
      throwZip("invalid-zip", "Central file header length exceeds bounds");
    }

    if (
      compressedSize === ZIP64_UINT32_SENTINEL ||
      uncompressedSize === ZIP64_UINT32_SENTINEL ||
      localHeaderOffset === ZIP64_UINT32_SENTINEL
    ) {
      throwZip("unsupported-zip", "ZIP64 entry sizes are not supported");
    }

    const encrypted = (generalPurposeBitFlag & ENCRYPTED_FLAG) !== 0;
    if (
      !encrypted &&
      compressionMethod !== COMPRESSION_STORE &&
      compressionMethod !== COMPRESSION_DEFLATE
    ) {
      throwZip(
        "unsupported-zip",
        `Unsupported ZIP compression method: ${compressionMethod}`,
      );
    }

    const nameBytes = bytes.subarray(nameOffset, nameOffset + fileNameLength);
    const name = decodeEntryName(nameBytes, generalPurposeBitFlag);
    assertSafeZipEntryName(name);

    const local = verifyLocalFileHeader(
      bytes,
      view,
      eocd.centralDirectoryOffset,
      {
        compressedSize,
        compressionMethod,
        crc32,
        encrypted,
        generalPurposeBitFlag,
        localHeaderOffset,
        name,
        uncompressedSize,
      },
    );

    entries.push({
      compressedSize,
      compressionMethod,
      crc32,
      dataEnd: local.dataEnd,
      dataOffset: local.dataOffset,
      encrypted: local.encrypted,
      generalPurposeBitFlag,
      localHeaderOffset,
      name,
      normalizedName: normalizeZipEntryName(name),
      recordEnd: local.recordEnd,
      uncompressedSize,
    });
    offset = nextOffset;
  }

  if (offset !== centralDirectoryEnd || entries.length !== eocd.entryCount) {
    throwZip("invalid-zip", "Central directory entry count mismatch");
  }

  // 校验所有本地条目区间互不重叠，阻止重叠数据区型 ZIP 炸弹。
  const sortedByOffset = [...entries].sort(
    (a, b) => a.localHeaderOffset - b.localHeaderOffset,
  );
  for (let i = 1; i < sortedByOffset.length; i += 1) {
    if (sortedByOffset[i - 1].recordEnd > sortedByOffset[i].localHeaderOffset) {
      throwZip("unsafe-entry", "Overlapping ZIP local entry regions detected");
    }
  }

  return entries;
};
