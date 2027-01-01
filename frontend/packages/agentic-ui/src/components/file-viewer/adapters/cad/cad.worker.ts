/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  CadReadBudgetError,
  configureCadReadBudget,
  DwgReader,
  DwgReaderConfiguration,
  ReadStage,
} from "@node-projects/acad-ts";
import { compileCadDocument, CadCompileError } from "./compiler";
import { CAD_HARD_LIMITS } from "./limits";
import { readSavedThumbnail } from "./preview";
import {
  describeCadFallback,
  handleCadReaderNotification,
  isKnownCadContentError,
} from "./reader-errors";
import { CAD_PROTOCOL_VERSION } from "./types";
import type {
  CadDiagnostics,
  CadLimits,
  CadWorkerMessage,
  CadWorkerRequest,
  PreparedCadDocument,
} from "./types";

type MessagePayload<T> = T extends unknown
  ? Omit<T, "version" | "taskId">
  : never;
type WorkerScope = {
  onmessage: ((event: MessageEvent<CadWorkerRequest>) => void) | null;
  postMessage: (message: CadWorkerMessage, transfer?: Transferable[]) => void;
};
const scope = globalThis as unknown as WorkerScope;
const fallbackDiagnostics = (description: string): CadDiagnostics => ({
  notices: [{ code: "saved-preview", message: description, count: 1 }],
  entityCount: 0,
  renderedEntityCount: 0,
  skippedEntityCount: 0,
  has3d: false,
  partial: true,
});
const validLimits = (limits: CadLimits) =>
  limits &&
  (Object.keys(CAD_HARD_LIMITS) as (keyof CadLimits)[]).every(
    (key) =>
      Number.isSafeInteger(limits[key]) &&
      limits[key] > 0 &&
      limits[key] <= CAD_HARD_LIMITS[key],
  );
scope.onmessage = async ({ data }) => {
  if (
    data?.version !== CAD_PROTOCOL_VERSION ||
    !Number.isSafeInteger(data.taskId) ||
    !(data.bytes instanceof ArrayBuffer) ||
    !validLimits(data.limits) ||
    (data.maxFileBytes !== false &&
      (!Number.isSafeInteger(data.maxFileBytes) || data.maxFileBytes < 0))
  )
    return;
  const { bytes, limits, maxFileBytes, taskId } = data;
  const send = (
    message: MessagePayload<Exclude<CadWorkerMessage, { type: "ready" }>>,
    transfer?: Transferable[],
  ) =>
    scope.postMessage(
      { ...message, version: CAD_PROTOCOL_VERSION, taskId } as CadWorkerMessage,
      transfer,
    );
  if (typeof maxFileBytes === "number" && bytes.byteLength > maxFileBytes) {
    send({
      type: "failure",
      reason: "oversized",
      description: "图纸大小超过配置的预览上限，请下载原文件。",
    });
    return;
  }
  let thumbnail: Awaited<ReturnType<typeof readSavedThumbnail>>;
  try {
    thumbnail = await readSavedThumbnail(bytes);
  } catch {
    send({
      type: "failure",
      reason: "unexpected",
      description: "图纸缩略图准备出现意外错误。",
    });
    return;
  }
  if (thumbnail) {
    const copy = { ...thumbnail, pixels: thumbnail.pixels.slice() };
    send({ type: "thumbnail", thumbnail: copy }, [copy.pixels.buffer]);
  }
  let prepared: PreparedCadDocument;
  let phase: "parse" | "compile" = "parse";
  try {
    const version = new TextDecoder().decode(
      new Uint8Array(bytes, 0, Math.min(6, bytes.byteLength)),
    );
    // Only the paths exercised by the DWG corpus and hostile-size tests are enabled.
    if (!["AC1015", "AC1018", "AC1021", "AC1024", "AC1027"].includes(version))
      throw new CadCompileError(
        "corrupt-or-unsupported-cad",
        "此 DWG 版本尚未通过完整解析验证，显示文件保存时缩略图。",
      );
    configureCadReadBudget({
      maxAllocationBytes: 64 * 1024 * 1024,
      maxOperations: 10_000_000,
      timeoutMs: limits.parseTimeoutMs,
    });
    const configuration = new DwgReaderConfiguration();
    configuration.failsafe = false;
    configuration.ignoreProxyGraphics = false;
    configuration.keepUnknownEntities = true;
    configuration.readSummaryInfo = false;
    configuration.compactPolylineVertices = true;
    configuration.compactObjectIndex = true;
    // The parsed document stays in this Worker; the viewer never edits its references.
    configuration.readOnlyPreview = true;
    let count = 0,
      lastProgress = 0;
    const reader = new DwgReader(bytes, (_sender, event) =>
      handleCadReaderNotification(event),
    );
    const hasScalarProgress = Object.hasOwn(reader, "onProgressStage");
    reader.configuration = configuration;
    reader.onProgressStage = (stage) => {
      if (stage === ReadStage.Read && ++count > limits.maxDecodedObjects)
        throw new CadReadBudgetError();
      const now = Date.now();
      if (now - lastProgress > 100) {
        lastProgress = now;
        send({ type: "progress", phase: "parse" });
      }
    };
    send({ type: "progress", phase: "parse" });
    let document: ReturnType<DwgReader["read"]>;
    try {
      if (!hasScalarProgress)
        throw new Error("CAD parser progress guard is unavailable.");
      document = reader.read();
    } finally {
      reader.dispose();
    }
    send({ type: "progress", phase: "compile", value: 0 });
    phase = "compile";
    prepared = compileCadDocument(document, limits, (value) => {
      const now = Date.now();
      if (now - lastProgress > 100 || value === 1) {
        lastProgress = now;
        send({ type: "progress", phase: "compile", value });
      }
    });
    if (thumbnail) prepared.thumbnail = thumbnail;
  } catch (error) {
    const knownContentError =
      phase === "parse" && isKnownCadContentError(error);
    if (
      !(error instanceof CadReadBudgetError) &&
      !(error instanceof CadCompileError) &&
      !knownContentError
    ) {
      send({
        type: "failure",
        reason: "unexpected",
        description: "图纸解析或图形准备出现意外错误。",
      });
      return;
    }
    const reason =
      error instanceof CadReadBudgetError
        ? "cad-security-limit"
        : error instanceof CadCompileError
          ? error.reason
          : "corrupt-or-unsupported-cad";
    const description = describeCadFallback(
      error instanceof CadReadBudgetError
        ? "图纸解码或图形复杂度超过安全预览上限，显示保存时缩略图。"
        : error instanceof CadCompileError
          ? error.message
          : "图纸无法可靠解析。",
      !!thumbnail,
    );
    if (!thumbnail) {
      send({ type: "failure", reason, description });
      return;
    }
    prepared = {
      kind: "thumbnail",
      thumbnail,
      diagnostics: fallbackDiagnostics(description),
      fallbackDescription: description,
    };
  } finally {
    configureCadReadBudget(null);
  }
  const transfer: Transferable[] = [];
  if (prepared.kind === "geometry")
    for (const batch of prepared.batches) {
      transfer.push(batch.positions.buffer, batch.colors.buffer);
      if (batch.adaptiveColors) transfer.push(batch.adaptiveColors.buffer);
      if (batch.primitiveKinds) transfer.push(batch.primitiveKinds.buffer);
      if (batch.layerIndices) transfer.push(batch.layerIndices.buffer);
      if (batch.drawOrders) transfer.push(batch.drawOrders.buffer);
    }
  if (prepared.thumbnail) transfer.push(prepared.thumbnail.pixels.buffer);
  send({ type: "result", prepared }, transfer);
};
scope.postMessage({ version: CAD_PROTOCOL_VERSION, type: "ready" });
