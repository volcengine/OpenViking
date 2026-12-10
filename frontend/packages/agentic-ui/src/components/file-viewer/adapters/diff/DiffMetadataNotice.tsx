/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  ArrowRight,
  Copy,
  FileCheck,
  FileCog,
  FileMinus,
  FilePlus,
  FileSymlink,
} from "lucide-react";
import { displayCodeText, type DiffEntry } from "./model";
import type { DiffTranslate } from "./messages";

const icons = {
  renamed: FileSymlink,
  copied: Copy,
  mode: FileCog,
  added: FilePlus,
  deleted: FileMinus,
  modified: FileCheck,
};

// Git 的 SHA-1 / SHA-256 空 blob；没有 hunk 本身不能证明文件为空。
const emptyBlobIds = [
  "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
  "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813",
];

const hasEmptyContents = (entry: DiffEntry) => {
  const index = entry.rawHeaders.find((line) => line.startsWith("index "));
  const objectId = index?.match(
    /^index ([\da-f]{7,64})\.\.([\da-f]{7,64})(?:\s|$)/i,
  )?.[entry.status === "added" ? 2 : 1];
  return (
    objectId !== undefined &&
    emptyBlobIds.some((id) => id.startsWith(objectId.toLowerCase()))
  );
};

export const DiffMetadataNotice = ({
  entry,
  prefix,
  t,
}: {
  entry: DiffEntry;
  prefix: string;
  t: DiffTranslate;
}) => {
  const Icon = icons[entry.status];
  const addedOrDeleted = entry.status === "added" || entry.status === "deleted";
  const emptyFile = addedOrDeleted && hasEmptyContents(entry);
  const title = {
    renamed: t("renamedOnly"),
    copied: t("copiedOnly"),
    mode: t("modeOnly"),
    added: t(emptyFile ? "emptyFileAdded" : "fileAdded"),
    deleted: t(emptyFile ? "emptyFileDeleted" : "fileDeleted"),
    modified: t("metadataOnly"),
  }[entry.status];
  const path = entry.newPath ?? entry.oldPath;
  const pathChanged =
    entry.oldPath && entry.newPath && entry.oldPath !== entry.newPath;
  const modeChanged =
    entry.oldMode && entry.newMode && entry.oldMode !== entry.newMode;
  const fileMode = entry.newMode ?? entry.oldMode;
  const pathValue = (label: string, value: string, side?: "old" | "new") => {
    const displayPath = displayCodeText(value);
    const filenameStart = displayPath.lastIndexOf("/") + 1;
    return (
      <dl className={`${prefix}__metadata-path`} data-side={side}>
        <dt>{label}</dt>
        <dd>
          <code>
            <span className={`${prefix}__metadata-directory`}>
              {displayPath.slice(0, filenameStart)}
            </span>
            <span className={`${prefix}__metadata-filename`}>
              {displayPath.slice(filenameStart)}
            </span>
          </code>
        </dd>
      </dl>
    );
  };
  return (
    <section
      className={`${prefix}__metadata`}
      role="note"
      aria-label={t("metadataDetails")}
      data-diff-metadata
      data-change-kind={entry.status}
    >
      <div className={`${prefix}__metadata-heading`}>
        <span className={`${prefix}__metadata-icon`}>
          <Icon aria-hidden="true" />
        </span>
        <div>
          <h3>{title}</h3>
          <p>
            {t(
              emptyFile
                ? "emptyFileDescription"
                : addedOrDeleted
                  ? "fileContentsMissing"
                  : "noTextChanges",
            )}
          </p>
        </div>
      </div>
      {pathChanged ? (
        <div className={`${prefix}__metadata-comparison`}>
          {pathValue(t("oldPath"), entry.oldPath!, "old")}
          <ArrowRight
            className={`${prefix}__metadata-arrow`}
            aria-hidden="true"
          />
          {pathValue(t("newPath"), entry.newPath!, "new")}
        </div>
      ) : (
        path && pathValue(t("filePath"), path)
      )}
      {fileMode && (
        <dl className={`${prefix}__metadata-mode`}>
          <dt>{t("fileMode")}</dt>
          <dd>
            {modeChanged ? (
              <>
                <code>{entry.oldMode}</code>
                {" → "}
                <code data-side="new">{entry.newMode}</code>
              </>
            ) : (
              <code>{fileMode}</code>
            )}
          </dd>
        </dl>
      )}
    </section>
  );
};
