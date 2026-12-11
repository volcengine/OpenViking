/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { Fragment } from "react";
import {
  displayCodeText,
  type DiffEntry,
  type PreparedDiffDocument,
} from "./model";
import type { DiffTranslate } from "./messages";

export const entryLabel = (entry: DiffEntry, t: DiffTranslate) => {
  if (entry.oldPath && entry.newPath && entry.oldPath !== entry.newPath)
    return `${entry.oldPath} → ${entry.newPath}`;
  return (
    entry.newPath ?? entry.oldPath ?? `${t("unnamed")} ${entry.entryIndex + 1}`
  );
};

export const entryStatusLabel = (entry: DiffEntry, t: DiffTranslate) =>
  entry.kind === "binary"
    ? `${t(entry.status)} · ${t("binaryLabel")}`
    : t(entry.status);

export const DiffFileNavigation = ({
  document,
  active,
  prefix,
  t,
  onSelect,
}: {
  document: PreparedDiffDocument;
  active?: DiffEntry;
  prefix: string;
  t: DiffTranslate;
  onSelect: (entry: DiffEntry) => void;
}) => {
  if (document.entries.length < 2) return null;
  return (
    <nav className={`${prefix}__navigation`} aria-label={t("files")}>
      <div className={`${prefix}__navigation-title`}>
        {t("files")} ({document.entries.length})
      </div>
      {document.entries.map((entry, index) => {
        const part = document.parts[entry.partIndex];
        const firstInPart =
          index === 0 ||
          document.entries[index - 1].partIndex !== entry.partIndex;
        return (
          <Fragment key={entry.id}>
            {firstInPart && part?.title && (
              <div className={`${prefix}__part`}>
                {displayCodeText(part.title)}
              </div>
            )}
            <button
              type="button"
              className={`${prefix}__file`}
              aria-current={active?.id === entry.id ? "true" : undefined}
              onClick={() => onSelect(entry)}
            >
              <span className={`${prefix}__file-path`}>
                {displayCodeText(entryLabel(entry, t))}
              </span>
              <span className={`${prefix}__file-status`}>
                {entryStatusLabel(entry, t)}
              </span>
              {entry.kind !== "metadata" && entry.additions !== undefined && (
                <span className={`${prefix}__counts`}>
                  <span className="is-added">+{entry.additions}</span>{" "}
                  <span className="is-deleted">−{entry.deletions}</span>
                </span>
              )}
            </button>
          </Fragment>
        );
      })}
    </nav>
  );
};
