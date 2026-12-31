/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useRendererLoading } from "../../core/use-renderer-loading";

import { useConfig } from "../../../config-provider";
import type { IRange } from "@univerjs/core";
import { type FC, useEffect, useRef, useState } from "react";

import type {
  ContentRendererProps,
  FileViewerAnnotation,
  FileViewerSelection,
  PreparedTable,
  ViewerHandle,
  ViewerZoomState,
} from "../../core/types";
import {
  createTableAnnotationOverlay,
  type TableAnnotationFacade,
  type TableAnnotationOverlay,
} from "./tableAnnotationOverlay";
import type { TableSelectionRange, TableSelectionPayload } from "./types";
import "@univerjs/preset-sheets-core/lib/index.css";

type Props = ContentRendererProps<PreparedTable> & {
  emitSelection?: (selection: FileViewerSelection | null) => void;
};

interface UniverInstance {
  createUnit: (type: number, data: unknown) => unknown;
  dispose: () => void;
  registerPlugin: (plugin: UniverPlugin, options?: unknown) => unknown;
}

interface UniverCoreModule {
  LogLevel: { WARN: unknown };
  RANGE_TYPE: typeof import("@univerjs/core").RANGE_TYPE;
  Univer: new (config: Record<string, unknown>) => UniverInstance;
}

interface UniverFacadeModule {
  FUniver: { newAPI: (univer: UniverInstance) => FUniver };
}

interface UniverPlugin {
  pluginName: string;
}

interface UniverPreset {
  plugins: Array<UniverPlugin | [UniverPlugin, unknown]>;
}

interface Disposable {
  dispose: () => void;
}

interface FWorksheet {
  getSheetId: () => string;
  getSheetName: () => string;
  getSelection: () => {
    getActiveRangeList: () => Array<{ getRange: () => IRange }>;
  } | null;
  getZoom: () => number;
  refreshCanvas: () => unknown;
  zoom: (ratio: number) => unknown;
}

interface FWorkbook {
  getId: () => string;
  getActiveSheet: () => FWorksheet | undefined;
  getSheets: () => FWorksheet[];
  onSelectionChange: (callback: (ranges: IRange[]) => void) => Disposable;
}

interface FUniver extends TableAnnotationFacade {
  Event: { ActiveSheetChanged: "ActiveSheetChanged" };
  addEvent: (
    event: "ActiveSheetChanged",
    callback: (event: { workbook: FWorkbook; activeSheet: FWorksheet }) => void,
  ) => Disposable;
  getActiveWorkbook: () => FWorkbook | undefined;
}

const toTableSelectionRange = (
  range: IRange,
  rangeTypes: UniverCoreModule["RANGE_TYPE"],
): TableSelectionRange => {
  switch (range.rangeType) {
    case rangeTypes.ROW:
      return { rangeType: "row", r1: range.startRow, r2: range.endRow };
    case rangeTypes.COLUMN:
      return {
        rangeType: "column",
        c1: range.startColumn,
        c2: range.endColumn,
      };
    case rangeTypes.ALL:
      return { rangeType: "all" };
    default:
      return {
        rangeType: "normal",
        c1: range.startColumn,
        c2: range.endColumn,
        r1: range.startRow,
        r2: range.endRow,
      };
  }
};

const disposeUniverAfterCommit = (univer: UniverInstance): Promise<void> => {
  return new Promise((resolve) => {
    setTimeout(() => {
      try {
        univer.dispose();
      } catch {
        // ignore disposal errors
      } finally {
        resolve();
      }
    }, 0);
  });
};

export const TableViewer: FC<Props> = ({
  annotations = [],
  emitSelection,
  fileName,
  onLoadingChange,
  onViewerStateChange,
  prepared,
  registerHandle,
  reportError,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");

  const containerRef = useRef<HTMLDivElement>(null);
  const univerRef = useRef<UniverInstance | null>(null);
  const facadeRef = useRef<FUniver | null>(null);
  const annotationOverlayRef = useRef<TableAnnotationOverlay | null>(null);
  const selectionDisposableRef = useRef<Disposable | null>(null);
  const sheetActivationDisposableRef = useRef<Disposable | null>(null);
  const annotationsRef = useRef<readonly FileViewerAnnotation[]>(annotations);
  annotationsRef.current = annotations;
  const pendingDisposalRef = useRef<Promise<void>>(Promise.resolve());
  const [loading, setLoading] = useState(true);
  useRendererLoading(onLoadingChange, loading);
  const [initError, setInitError] = useState<string | null>(null);
  const [zoomRatio, setZoomRatio] = useState(1);

  useEffect(() => {
    if (!prepared || !containerRef.current) return;

    let disposed = false;
    const container = containerRef.current;

    const init = async () => {
      try {
        const [coreModule, facadeModule, presetModule, localeModule] =
          await Promise.all([
            import("@univerjs/core"),
            import("@univerjs/core/facade"),
            import("@univerjs/preset-sheets-core"),
            import("@univerjs/preset-sheets-core/locales/zh-CN"),
          ]);

        if (disposed) return;
        await pendingDisposalRef.current;
        if (disposed) return;

        const { LogLevel, RANGE_TYPE, Univer } =
          coreModule as unknown as UniverCoreModule;
        const { FUniver } = facadeModule as unknown as UniverFacadeModule;
        const UniverSheetsCorePreset = (
          presetModule as unknown as {
            UniverSheetsCorePreset: (config: unknown) => UniverPreset;
          }
        ).UniverSheetsCorePreset;
        const zhCN =
          (localeModule.default as Record<string, unknown>) ??
          (localeModule as unknown as Record<string, unknown>);

        const univer = new Univer({
          logLevel: LogLevel.WARN,
          locale: "zhCN",
          locales: { zhCN: zhCN },
        });
        const preset = UniverSheetsCorePreset({
          container,
          footer: true,
          header: false,
          toolbar: false,
        });
        const plugins = new Map<
          string,
          { plugin: UniverPlugin; options: unknown }
        >();

        for (const entry of preset.plugins) {
          const [plugin, options] = Array.isArray(entry)
            ? entry
            : [entry, undefined];
          plugins.delete(plugin.pluginName);
          plugins.set(plugin.pluginName, { plugin, options });
        }
        for (const { plugin, options } of plugins.values()) {
          univer.registerPlugin(plugin, options);
        }
        const univerAPI = FUniver.newAPI(univer);

        if (disposed) {
          pendingDisposalRef.current = disposeUniverAfterCommit(univer);
          return;
        }

        univerRef.current = univer;
        facadeRef.current = univerAPI;

        // UniverType.UNIVER_SHEET = 2
        univer.createUnit(2, {
          ...(prepared.workbookData as object),
          name: fileName || "Workbook",
        });

        // Read initial zoom after render
        requestAnimationFrame(() => {
          if (disposed) return;
          try {
            annotationOverlayRef.current = createTableAnnotationOverlay(
              univerAPI,
              annotationsRef.current,
              containerRef.current,
            );
            const sheet = univerAPI.getActiveWorkbook()?.getActiveSheet();
            if (sheet) {
              const z = sheet.getZoom();
              setZoomRatio(z > 0 ? z : 1);
            }
            const workbook = univerAPI.getActiveWorkbook();
            if (emitSelection && workbook) {
              const publishSelection = (
                selections: IRange[],
                activeSheet?: FWorksheet,
              ) => {
                if (disposed) return;
                if (!selections.length) {
                  emitSelection(null);
                  return;
                }
                const sheet = activeSheet ?? workbook.getActiveSheet();
                if (!sheet) {
                  emitSelection(null);
                  return;
                }
                const payload: TableSelectionPayload = {
                  ranges: selections.map((selection) =>
                    toTableSelectionRange(selection, RANGE_TYPE),
                  ),
                  sheetId: sheet.getSheetId(),
                  sheetName: sheet.getSheetName(),
                  type: "table-ranges",
                };
                emitSelection({
                  fileType: "table",
                  payload,
                  viewMode: "preview",
                });
              };
              selectionDisposableRef.current?.dispose();
              sheetActivationDisposableRef.current?.dispose();
              selectionDisposableRef.current =
                workbook.onSelectionChange(publishSelection);
              sheetActivationDisposableRef.current = univerAPI.addEvent(
                univerAPI.Event.ActiveSheetChanged,
                ({ workbook: activatedWorkbook, activeSheet }) => {
                  if (
                    disposed ||
                    activatedWorkbook.getId() !== workbook.getId()
                  )
                    return;
                  const selections =
                    activeSheet.getSelection()?.getActiveRangeList() ?? [];
                  publishSelection(
                    selections.map((range) => range.getRange()),
                    activeSheet,
                  );
                },
              );
            }
          } catch {
            // facade may not be ready
          }
        });

        setLoading(false);
      } catch (err) {
        if (disposed) return;
        const message = err instanceof Error ? err.message : String(err);
        setInitError(message);
        reportError(err instanceof Error ? err : new Error(message));
      }
    };

    init();

    return () => {
      disposed = true;
      const univer = univerRef.current;
      selectionDisposableRef.current?.dispose();
      selectionDisposableRef.current = null;
      sheetActivationDisposableRef.current?.dispose();
      sheetActivationDisposableRef.current = null;
      annotationOverlayRef.current?.dispose();
      annotationOverlayRef.current = null;
      univerRef.current = null;
      if (univer) {
        pendingDisposalRef.current = disposeUniverAfterCommit(univer);
      }
      facadeRef.current = null;
    };
  }, [emitSelection, prepared, fileName, reportError]);

  useEffect(() => {
    annotationOverlayRef.current?.update(annotations);
  }, [annotations]);

  // Register zoom handle for external toolbar
  useEffect(() => {
    if (loading || initError) return;

    const getCurrentZoom = (): number => {
      try {
        const sheet = facadeRef.current?.getActiveWorkbook()?.getActiveSheet();
        return sheet?.getZoom() ?? zoomRatio;
      } catch {
        return zoomRatio;
      }
    };

    const setZoom = (ratio: number) => {
      try {
        const sheet = facadeRef.current?.getActiveWorkbook()?.getActiveSheet();
        if (sheet) {
          sheet.zoom(ratio);
          setZoomRatio(ratio);
        }
      } catch {
        // ignore zoom errors
      }
    };

    const zoomState: ViewerZoomState = {
      fit: "none",
      max: 4,
      min: 0.25,
      value: getCurrentZoom(),
    };

    onViewerStateChange({ zoom: zoomState });

    const handle: ViewerHandle = {
      zoom: {
        fitContainer: () => setZoom(1),
        fitWidth: () => setZoom(1),
        getState: () => ({
          ...zoomState,
          value: getCurrentZoom(),
        }),
        reset: () => setZoom(1),
        zoomIn: () => setZoom(Math.min(4, getCurrentZoom() + 0.1)),
        zoomOut: () => setZoom(Math.max(0.25, getCurrentZoom() - 0.1)),
        zoomTo: (scale: number) => setZoom(Math.min(4, Math.max(0.25, scale))),
      },
    };

    registerHandle(handle);
    return () => registerHandle(null);
  }, [loading, initError, zoomRatio, onViewerStateChange, registerHandle]);

  if (!prepared) return null;

  return (
    <div
      className={`${prefixCls}-table`}
      data-file-viewer-table
      role="region"
      aria-label={fileName}
    >
      {prepared.isPartial && (
        <div className={`${prefixCls}-table__partial-notice`}>
          文件较大，仅展示前 10,000 行内容
        </div>
      )}
      {prepared.warnings.includes("formula-cache-missing") && (
        <div className={`${prefixCls}-table__warning`}>
          部分公式没有缓存结果，当前显示公式文本
        </div>
      )}
      <div className={`${prefixCls}-table__container`} ref={containerRef} />
      {initError && (
        <div className={`${prefixCls}-table__error`}>表格加载失败</div>
      )}
    </div>
  );
};

export const createTableViewerComponent = (
  emitSelection?: (selection: FileViewerSelection | null) => void,
): FC<ContentRendererProps<PreparedTable>> => {
  const ConfiguredTableViewer: FC<ContentRendererProps<PreparedTable>> = (
    props,
  ) => <TableViewer {...props} emitSelection={emitSelection} />;
  ConfiguredTableViewer.displayName = "ConfiguredTableViewer";
  return ConfiguredTableViewer;
};

export default TableViewer;
