/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { FileViewerAnnotation, XLSXAnchor } from "../../core/types";
import {
  DEFAULT_ANNOTATION_THEME,
  type AnnotationTheme,
  getSafeAnnotationColor,
  resolveAnnotationTheme,
} from "../../shared";

interface Disposable {
  dispose: () => void;
}

interface TableCellCoordinates {
  actualColumn: number;
  actualRow: number;
  endX: number;
  endY: number;
  isMerged: boolean;
  isMergedMainCell: boolean;
  mergeInfo: {
    endColumn: number;
    endRow: number;
    endX: number;
    endY: number;
    startColumn: number;
    startRow: number;
    startX: number;
    startY: number;
  };
  startX: number;
  startY: number;
}

interface TableCellRenderInfo {
  col: number;
  primaryWithCoord: TableCellCoordinates;
  row: number;
  subUnitId: string;
}

interface TableCustomRender {
  drawWith: (
    context: CanvasRenderingContext2D,
    info: TableCellRenderInfo,
  ) => void;
  zIndex?: number;
}

export interface TableAnnotationFacade {
  getActiveWorkbook: () =>
    | {
        getSheets: () => Array<{ refreshCanvas: () => unknown }>;
      }
    | undefined;
  getSheetHooks: () => {
    onCellRender: (
      renderers: readonly TableCustomRender[],
      effect?: number,
      priority?: number,
    ) => Disposable;
  };
}

interface NormalizedAnnotation {
  color: string;
  endColumn: number;
  endRow: number;
  id: string;
  startColumn: number;
  startRow: number;
}

const normalizeCoordinate = (value: number) =>
  Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;

export const normalizeTableAnnotations = (
  annotations: readonly FileViewerAnnotation[],
  theme: AnnotationTheme = DEFAULT_ANNOTATION_THEME,
) => {
  const bySheet = new Map<string, NormalizedAnnotation[]>();
  for (const annotation of annotations) {
    const anchor = annotation.anchor as Partial<XLSXAnchor>;
    if (
      annotation.fileType !== "table" ||
      typeof anchor.sheetId !== "string" ||
      anchor.sheetId.length === 0 ||
      !anchor.range ||
      ![
        anchor.range.r1,
        anchor.range.r2,
        anchor.range.c1,
        anchor.range.c2,
      ].every((value) => typeof value === "number" && Number.isFinite(value))
    ) {
      continue;
    }
    const r1 = normalizeCoordinate(anchor.range.r1);
    const r2 = normalizeCoordinate(anchor.range.r2);
    const c1 = normalizeCoordinate(anchor.range.c1);
    const c2 = normalizeCoordinate(anchor.range.c2);
    const current = bySheet.get(anchor.sheetId) ?? [];
    current.push({
      color: getSafeAnnotationColor(annotation.color, theme.color),
      endColumn: Math.max(c1, c2),
      endRow: Math.max(r1, r2),
      id: annotation.id,
      startColumn: Math.min(c1, c2),
      startRow: Math.min(r1, r2),
    });
    bySheet.set(anchor.sheetId, current);
  }
  return bySheet;
};

const intersects = (
  annotation: NormalizedAnnotation,
  range: {
    endColumn: number;
    endRow: number;
    startColumn: number;
    startRow: number;
  },
) =>
  annotation.startRow <= range.endRow &&
  annotation.endRow >= range.startRow &&
  annotation.startColumn <= range.endColumn &&
  annotation.endColumn >= range.startColumn;

const getRenderedRange = (info: TableCellRenderInfo) => {
  const { primaryWithCoord } = info;
  if (primaryWithCoord.isMerged) return null;
  if (primaryWithCoord.isMergedMainCell) {
    return primaryWithCoord.mergeInfo;
  }
  return {
    endColumn: info.col,
    endRow: info.row,
    endX: primaryWithCoord.endX,
    endY: primaryWithCoord.endY,
    startColumn: info.col,
    startRow: info.row,
    startX: primaryWithCoord.startX,
    startY: primaryWithCoord.startY,
  };
};

const drawAnnotation = (
  context: CanvasRenderingContext2D,
  range: NonNullable<ReturnType<typeof getRenderedRange>>,
  color: string,
  theme: AnnotationTheme,
) => {
  const width = Math.max(0, range.endX - range.startX);
  const height = Math.max(0, range.endY - range.startY);
  if (width === 0 || height === 0) return;

  context.save();
  context.fillStyle = color;
  context.globalAlpha = theme.fillOpacity;
  context.fillRect(range.startX, range.startY, width, height);
  context.globalAlpha = theme.borderOpacity;
  context.lineWidth = 1;
  context.strokeStyle = color;
  context.strokeRect(
    range.startX + 0.5,
    range.startY + 0.5,
    Math.max(0, width - 1),
    Math.max(0, height - 1),
  );
  context.restore();
};

export interface TableAnnotationOverlay {
  dispose: () => void;
  update: (annotations: readonly FileViewerAnnotation[]) => void;
}

export const createTableAnnotationOverlay = (
  facade: TableAnnotationFacade,
  initialAnnotations: readonly FileViewerAnnotation[],
  hostElement?: Element | null,
): TableAnnotationOverlay => {
  let theme = resolveAnnotationTheme(hostElement);
  let annotationsBySheet = normalizeTableAnnotations(initialAnnotations, theme);
  const renderer: TableCustomRender = {
    drawWith: (context, info) => {
      const annotations = annotationsBySheet.get(info.subUnitId);
      if (!annotations || annotations.length === 0) return;
      const renderedRange = getRenderedRange(info);
      if (!renderedRange) return;
      for (const annotation of annotations) {
        if (intersects(annotation, renderedRange)) {
          drawAnnotation(context, renderedRange, annotation.color, theme);
        }
      }
    },
    zIndex: 10,
  };
  const disposable = facade.getSheetHooks().onCellRender([renderer]);

  const refresh = () => {
    facade
      .getActiveWorkbook()
      ?.getSheets()
      .forEach((sheet) => sheet.refreshCanvas());
  };

  refresh();
  return {
    dispose: () => {
      disposable.dispose();
      annotationsBySheet = new Map();
      refresh();
    },
    update: (annotations) => {
      theme = resolveAnnotationTheme(hostElement);
      annotationsBySheet = normalizeTableAnnotations(annotations, theme);
      refresh();
    },
  };
};
