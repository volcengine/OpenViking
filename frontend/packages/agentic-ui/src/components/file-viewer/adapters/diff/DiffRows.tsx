/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { Fragment, type CSSProperties } from "react";
import clsx from "clsx";
import { CodeText, type CodeDecoration } from "../../shared/CodeText";
import {
  displayCodeText,
  type DiffEntry,
  type DiffHunk,
  type DiffLine,
  type EntryPresentation,
} from "./model";
import type { DiffTranslate } from "./messages";
import type { useDiffSelection } from "./use-diff-selection";

type MatrixRow =
  | { kind: "header"; hunk: DiffHunk }
  | { kind: "gap"; id: string }
  | { kind: "code"; id: string; old?: DiffLine; new?: DiffLine }
  | { kind: "eof"; id: string; old: boolean; new: boolean };

const matrix = (
  entry: DiffEntry,
  hunks: readonly DiffHunk[],
  collapsed: ReadonlySet<string>,
): MatrixRow[] => {
  const rows: MatrixRow[] = [];
  for (const hunk of hunks) {
    const previous =
      entry.hunks[entry.hunks.findIndex((item) => item.id === hunk.id) - 1];
    if (
      hunk.oldStart > (previous ? previous.oldStart + previous.oldLines : 1) ||
      hunk.newStart > (previous ? previous.newStart + previous.newLines : 1)
    )
      rows.push({ kind: "gap", id: `${hunk.id}/gap` });
    rows.push({ kind: "header", hunk });
    if (collapsed.has(hunk.id)) continue;
    for (let offset = 0; offset < hunk.lines.length; ) {
      const line = hunk.lines[offset];
      if (line.kind === "context") {
        rows.push({ kind: "code", id: line.id, old: line, new: line });
        if (line.noNewlineAtEnd)
          rows.push({
            kind: "eof",
            id: `${line.id}/eof`,
            old: true,
            new: true,
          });
        offset++;
      } else {
        const removed: DiffLine[] = [];
        const added: DiffLine[] = [];
        while (
          offset < hunk.lines.length &&
          hunk.lines[offset].kind !== "context"
        ) {
          const item = hunk.lines[offset++];
          (item.kind === "delete" ? removed : added).push(item);
        }
        for (
          let pair = 0;
          pair < Math.max(removed.length, added.length);
          pair++
        ) {
          const old = removed[pair];
          const next = added[pair];
          rows.push({
            kind: "code",
            id: `${hunk.id}/pair${offset}/${pair}`,
            old,
            new: next,
          });
          if (old?.noNewlineAtEnd || next?.noNewlineAtEnd)
            rows.push({
              kind: "eof",
              id: `${hunk.id}/eof${offset}/${pair}`,
              old: !!old?.noNewlineAtEnd,
              new: !!next?.noNewlineAtEnd,
            });
        }
      }
    }
  }
  return rows;
};

interface Props {
  prefix: string;
  entry: DiffEntry;
  presentation: EntryPresentation;
  split: boolean;
  hunks: readonly DiffHunk[];
  collapsed: ReadonlySet<string>;
  onToggle: (hunk: DiffHunk) => void;
  t: DiffTranslate;
  selection: ReturnType<typeof useDiffSelection>;
  decorations: (
    line: DiffLine,
    side: "old" | "new" | "both",
  ) => readonly CodeDecoration[];
  emptyAnnotation: (
    line: DiffLine,
    side: "old" | "new" | "both",
  ) => CSSProperties | undefined;
}

export const DiffRows = ({
  prefix,
  entry,
  presentation,
  split,
  hunks,
  collapsed,
  onToggle,
  t,
  selection,
  decorations,
  emptyAnnotation,
}: Props) => {
  const header = (hunk: DiffHunk) => (
    <button
      type="button"
      className={`${prefix}__hunk`}
      aria-expanded={!collapsed.has(hunk.id)}
      aria-label={`${t(collapsed.has(hunk.id) ? "expand" : "collapse")}: ${displayCodeText(hunk.header)}`}
      onClick={() => onToggle(hunk)}
    >
      <span aria-hidden="true">{collapsed.has(hunk.id) ? "▸" : "▾"}</span>{" "}
      {displayCodeText(hunk.header)}
    </button>
  );
  const gutter = (line: DiffLine, side: "old" | "new") => {
    const number = side === "old" ? line.oldLine : line.newLine;
    if (number === undefined)
      return <span className={`${prefix}__gutter`} aria-hidden="true" />;
    return (
      <button
        type="button"
        className={`${prefix}__gutter`}
        data-diff-line-number={number}
        data-side={side}
        aria-label={`${t("selectLine")} ${t(side)} ${number}`}
        onPointerDown={(event) => {
          event.preventDefault();
          event.currentTarget.focus();
          selection.dragging.current = side;
          selection.selectLine(line, side, event.shiftKey);
        }}
        onPointerEnter={(event) => {
          if (event.buttons === 1 && selection.dragging.current === side)
            selection.selectLine(line, side, true);
        }}
        onClick={(event) => {
          if (event.detail === 0)
            selection.selectLine(line, side, event.shiftKey);
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          const sameSide = hunks
            .filter((hunk) => !collapsed.has(hunk.id))
            .flatMap((hunk) => hunk.lines)
            .filter((item) =>
              side === "old"
                ? item.oldLine !== undefined
                : item.newLine !== undefined,
            );
          const next =
            sameSide[
              sameSide.findIndex((item) => item.id === line.id) +
                (event.key === "ArrowDown" ? 1 : -1)
            ];
          if (!next) return;
          selection.selectLine(next, side, event.shiftKey);
          const nextNumber = side === "old" ? next.oldLine : next.newLine;
          event.currentTarget
            .closest("[data-file-viewer-diff]")
            ?.querySelector<HTMLElement>(
              `[data-diff-line-number="${nextNumber}"][data-side="${side}"]`,
            )
            ?.focus();
        }}
      >
        {number}
      </button>
    );
  };
  const code = (line: DiffLine, side: "old" | "new" | "both") => {
    const selected = selection.lineSelection;
    const selectedNumber =
      selected?.side === "old" ? line.oldLine : line.newLine;
    const active =
      selected &&
      selected.partIndex === entry.partIndex &&
      selected.entryIndex === entry.entryIndex &&
      (side === "both" || selected.side === side) &&
      selectedNumber !== undefined &&
      selectedNumber >= selected.startLine &&
      selectedNumber <= selected.endLine;
    const tokenSide =
      side === "old" || (side === "both" && line.kind === "delete")
        ? "old"
        : "new";
    const tokens = (
      tokenSide === "old" ? presentation.oldTokens : presentation.newTokens
    ).get(line.id);
    return (
      <div
        className={clsx(
          `${prefix}__line`,
          `is-${line.kind}`,
          active && "is-selected",
        )}
        data-diff-row={line.id}
        data-side={side}
        style={emptyAnnotation(line, side)}
      >
        {side === "both" ? (
          <>
            {gutter(line, "old")}
            {gutter(line, "new")}
          </>
        ) : (
          gutter(line, side)
        )}
        <span className={`${prefix}__operation`} aria-hidden="true">
          {line.kind === "delete" ? "−" : line.kind === "insert" ? "+" : " "}
        </span>
        <span
          className={`${prefix}__text`}
          data-diff-text
          data-line-id={line.id}
          data-diff-side={side}
          data-old-line={line.oldLine}
          data-new-line={line.newLine}
        >
          <CodeText
            text={displayCodeText(line.text)}
            segments={tokens}
            decorations={decorations(line, side)}
          />
        </span>
      </div>
    );
  };
  if (split) {
    const rows = matrix(entry, hunks, collapsed);
    return (
      <div className={`${prefix}__split`}>
        {(["old", "new"] as const).map((side) => (
          <div
            className={`${prefix}__column`}
            data-diff-column={side}
            role="group"
            aria-label={t(side)}
            key={side}
          >
            <div className={`${prefix}__column-lines`}>
              {rows.map((row) => {
                const key = row.kind === "header" ? row.hunk.id : row.id;
                if (row.kind === "header")
                  return <Fragment key={key}>{header(row.hunk)}</Fragment>;
                if (row.kind === "gap")
                  return (
                    <div
                      className={`${prefix}__gap`}
                      key={key}
                      title={t("gap")}
                      role="note"
                      aria-label={t("gap")}
                    >
                      ⋯
                    </div>
                  );
                if (row.kind === "eof")
                  return (
                    <div className={`${prefix}__eof`} key={key} role="note">
                      {row[side] ? t("noNewline") : ""}
                    </div>
                  );
                const line = row[side];
                return line ? (
                  <Fragment key={key}>{code(line, side)}</Fragment>
                ) : (
                  <div
                    className={`${prefix}__line is-empty`}
                    aria-hidden="true"
                    key={key}
                  />
                );
              })}
            </div>
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className={`${prefix}__unified`}>
      {hunks.map((hunk) => {
        const previous =
          entry.hunks[entry.hunks.findIndex((item) => item.id === hunk.id) - 1];
        const gap =
          hunk.oldStart >
            (previous ? previous.oldStart + previous.oldLines : 1) ||
          hunk.newStart >
            (previous ? previous.newStart + previous.newLines : 1);
        return (
          <Fragment key={hunk.id}>
            {gap && (
              <div
                className={`${prefix}__gap`}
                title={t("gap")}
                role="note"
                aria-label={t("gap")}
              >
                ⋯
              </div>
            )}
            {header(hunk)}
            {!collapsed.has(hunk.id) &&
              hunk.lines.map((line) => (
                <Fragment key={line.id}>
                  {code(line, "both")}
                  {line.noNewlineAtEnd && (
                    <div className={`${prefix}__eof`} role="note">
                      {t("noNewline")}
                    </div>
                  )}
                </Fragment>
              ))}
          </Fragment>
        );
      })}
    </div>
  );
};
