/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { FileViewerLocale } from "../../types";
import { cadMessages } from "./messages";
import { CAD_MAX_BATCHES, CAD_WORKER_BOOT_TIMEOUT_MS } from "./limits";
import type { ResolvedContent } from "../../core/resource";
import type { PrepareContext } from "../../core/types";
import type {
  CadAdapterOptions,
  CadDiagnostics,
  CadLimits,
  CadThumbnail,
  CadWorkerMessage,
  PreparedCadDocument,
} from "./types";
import { CAD_PROTOCOL_VERSION } from "./types";

let taskId = 0;
let occupied = false;
const queue: (() => void)[] = [];
const retained = new WeakMap<PreparedCadDocument, number>();
let retainedBytes = 0;
let retainedDocuments = 0;
export function releaseCadPrepared(prepared: PreparedCadDocument) {
  const bytes = retained.get(prepared);
  if (bytes === undefined) return;
  retained.delete(prepared);
  retainedBytes -= bytes;
  retainedDocuments--;
}
function retainPrepared(prepared: PreparedCadDocument): boolean {
  if (prepared.kind !== "geometry") return true;
  const bytes =
    prepared.batches.reduce(
      (sum, batch) =>
        sum +
        batch.positions.byteLength +
        batch.colors.byteLength +
        (batch.adaptiveColors?.byteLength ?? 0) +
        (batch.primitiveKinds?.byteLength ?? 0) +
        (batch.layerIndices?.byteLength ?? 0) +
        (batch.drawOrders?.byteLength ?? 0),
      0,
    ) + prepared.texts.reduce((sum, text) => sum + text.value.length * 2, 0);
  if (retainedDocuments >= 2 || retainedBytes + bytes > 128 * 1024 * 1024)
    return false;
  retained.set(prepared, bytes);
  retainedBytes += bytes;
  retainedDocuments++;
  return true;
}
const aborted = () => new DOMException("Aborted", "AbortError");
function acquire(
  signal: AbortSignal,
  messages: ReturnType<typeof cadMessages>,
): Promise<() => void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(aborted());
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (signal.aborted) {
        advance();
        reject(aborted());
        return;
      }
      occupied = true;
      let released = false;
      resolve(() => {
        if (!released) {
          released = true;
          advance();
        }
      });
    };
    const cancel = () => {
      clearTimeout(timer);
      const index = queue.indexOf(start);
      if (index >= 0) queue.splice(index, 1);
      signal.removeEventListener("abort", cancel);
      reject(aborted());
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (occupied) {
      if (queue.length >= 1) {
        signal.removeEventListener("abort", cancel);
        reject(fallbackError("cad-security-limit", messages.occupied));
        return;
      }
      queue.push(start);
      timer = setTimeout(() => {
        const index = queue.indexOf(start);
        if (index >= 0) queue.splice(index, 1);
        signal.removeEventListener("abort", cancel);
        reject(fallbackError("cad-timeout", messages.queueTimeout));
      }, 15_000);
    } else start();
  });
}
function advance() {
  const next = queue.shift();
  if (next) next();
  else occupied = false;
}
const fallbackError = (reason: string, description: string) =>
  Object.assign(new Error(description), {
    downloadReason: reason,
    downloadDescription: description,
  });
function validThumbnail(
  value: CadThumbnail | undefined,
): value is CadThumbnail {
  return (
    !!value &&
    value.kind === "rgba" &&
    Number.isSafeInteger(value.width) &&
    value.width > 0 &&
    Number.isSafeInteger(value.height) &&
    value.height > 0 &&
    value.width * value.height <= 1024 * 1024 &&
    value.pixels instanceof Uint8Array &&
    value.pixels.length === value.width * value.height * 4
  );
}
async function validatePrepared(
  prepared: PreparedCadDocument,
  limits: CadLimits,
  signal: AbortSignal,
) {
  let lastYield = performance.now();
  const yieldIfNeeded = async () => {
    if (signal.aborted) throw aborted();
    if (performance.now() - lastYield >= 4) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
  };
  if (
    !prepared ||
    (prepared.kind !== "geometry" && prepared.kind !== "thumbnail") ||
    !prepared.diagnostics ||
    !Array.isArray(prepared.diagnostics.notices) ||
    prepared.diagnostics.notices.length > 64
  )
    throw new Error("Invalid CAD worker result");
  if (prepared.thumbnail && !validThumbnail(prepared.thumbnail))
    throw new Error("Invalid CAD preview image");
  if (prepared.kind === "thumbnail") {
    if (!validThumbnail(prepared.thumbnail))
      throw new Error("Missing CAD preview image");
    return;
  }
  if (
    !Array.isArray(prepared.batches) ||
    prepared.batches.length > CAD_MAX_BATCHES ||
    !Array.isArray(prepared.texts) ||
    prepared.texts.length > 20_000 ||
    !Array.isArray(prepared.layers) ||
    prepared.layers.length > Math.min(4096, limits.maxDecodedObjects)
  )
    throw new Error("Invalid CAD geometry collections");
  let vertices = 0,
    bytes = 0,
    previousPrimitiveOrder = -1;
  for (const batch of prepared.batches) {
    if (
      (batch.kind !== "lines" &&
        batch.kind !== "triangles" &&
        batch.kind !== "mixed") ||
      !(batch.positions instanceof Float32Array) ||
      !(batch.colors instanceof Float32Array) ||
      batch.positions.length !== batch.colors.length ||
      batch.positions.length % 3 !== 0 ||
      batch.positions.length > 96_000 ||
      !Number.isSafeInteger(batch.drawOrder) ||
      typeof batch.layerId !== "string"
    )
      throw new Error("Invalid CAD geometry batch");
    if (
      batch.adaptiveColors &&
      (!(batch.adaptiveColors instanceof Uint8Array) ||
        batch.adaptiveColors.length !== batch.positions.length / 3)
    )
      throw new Error("Invalid CAD adaptive colors");
    const hasPrimitiveMetadata =
      batch.primitiveKinds !== undefined ||
      batch.layerIndices !== undefined ||
      batch.drawOrders !== undefined;
    if (hasPrimitiveMetadata || batch.kind === "mixed") {
      if (
        !(batch.primitiveKinds instanceof Uint8Array) ||
        !(batch.layerIndices instanceof Uint16Array) ||
        !(batch.drawOrders instanceof Uint32Array) ||
        batch.layerIndices.length !== batch.primitiveKinds.length ||
        batch.drawOrders.length !== batch.primitiveKinds.length ||
        batch.primitiveKinds.length * 6 > batch.positions.length ||
        batch.primitiveKinds.length * 9 < batch.positions.length
      )
        throw new Error("Invalid CAD primitive metadata");
      let primitiveVertices = 0;
      for (let index = 0; index < batch.primitiveKinds.length; index++) {
        const kind = batch.primitiveKinds[index];
        const order = batch.drawOrders[index];
        if (
          (kind !== 0 && kind !== 1) ||
          (batch.kind === "lines" && kind !== 0) ||
          (batch.kind === "triangles" && kind !== 1) ||
          batch.layerIndices[index] >= prepared.layers.length ||
          order <= previousPrimitiveOrder
        )
          throw new Error("Invalid CAD primitive metadata");
        previousPrimitiveOrder = order;
        primitiveVertices += kind + 2;
        if ((index & 8191) === 0) await yieldIfNeeded();
      }
      if (primitiveVertices * 3 !== batch.positions.length)
        throw new Error("Invalid CAD primitive vertex count");
      if (
        batch.drawOrders.length > 0 &&
        batch.drawOrders[0] !== batch.drawOrder
      )
        throw new Error("Invalid CAD primitive order");
    } else if (batch.positions.length % (batch.kind === "lines" ? 6 : 9) !== 0)
      throw new Error("Invalid CAD geometry batch");
    vertices += batch.positions.length / 3;
    bytes +=
      batch.positions.byteLength +
      batch.colors.byteLength +
      (batch.adaptiveColors?.byteLength ?? 0) +
      (batch.primitiveKinds?.byteLength ?? 0) +
      (batch.layerIndices?.byteLength ?? 0) +
      (batch.drawOrders?.byteLength ?? 0);
    if (vertices > limits.maxVertices || bytes > limits.maxGeometryBytes)
      throw new Error("CAD worker exceeded geometry budget");
    for (let index = 0; index < batch.positions.length; index++) {
      if (!Number.isFinite(batch.positions[index]))
        throw new Error("Invalid CAD coordinate");
      const color = batch.colors[index];
      if (!Number.isFinite(color) || color < 0 || color > 1)
        throw new Error("Invalid CAD color");
      if ((index & 16383) === 0) await yieldIfNeeded();
    }
  }
  if (
    !prepared.bounds ||
    ![...prepared.bounds.min, ...prepared.bounds.max].every(Number.isFinite) ||
    prepared.bounds.min.some((value, axis) => value > prepared.bounds.max[axis])
  )
    throw new Error("Invalid CAD bounds");
  if (prepared.focusBounds) {
    const focus = prepared.focusBounds;
    if (
      ![...focus.min, ...focus.max].every(Number.isFinite) ||
      focus.min.some(
        (value, axis) =>
          value < prepared.bounds.min[axis] ||
          value > focus.max[axis] ||
          focus.max[axis] > prepared.bounds.max[axis],
      )
    )
      throw new Error("Invalid CAD focus bounds");
  }
  let textBytes = 0;
  for (const layer of prepared.layers)
    if (
      typeof layer.id !== "string" ||
      typeof layer.name !== "string" ||
      layer.name.length > 256
    )
      throw new Error("Invalid CAD layer");
  for (const text of prepared.texts) {
    textBytes += text.value.length * 2;
    if (textBytes > 4 * 1024 * 1024)
      throw new Error("CAD text exceeded budget");
    if (
      typeof text.value !== "string" ||
      text.value.length > 16_384 ||
      ![
        ...text.position,
        ...text.direction,
        ...text.normal,
        ...(text.vertical ?? []),
        ...text.color,
        text.height,
      ].every(Number.isFinite) ||
      text.height <= 0
    )
      throw new Error("Invalid CAD text");
    await yieldIfNeeded();
  }
}

export async function prepareCad(
  content: ResolvedContent,
  context: PrepareContext,
  limits: CadLimits,
  maxFileBytes: number | false,
  options: CadAdapterOptions,
  locale: FileViewerLocale = "zh-CN",
): Promise<PreparedCadDocument> {
  const messages = cadMessages(locale);
  if (retainedDocuments >= 2)
    throw fallbackError("cad-security-limit", messages.occupied);
  context.reportProgress?.({
    phase: "cad-queue",
    label: messages.queue,
    value: 0.05,
    estimated: true,
  });
  const release = await acquire(context.signal, messages);
  try {
    if (context.signal.aborted) throw aborted();
    if (retainedDocuments >= 2)
      throw fallbackError("cad-security-limit", messages.occupied);
    context.reportProgress?.({
      phase: "cad-read",
      label: messages.read,
      value: 0.08,
      estimated: true,
    });
    const bytes = await content.getArrayBuffer();
    if (context.signal.aborted) throw aborted();
    if (typeof maxFileBytes === "number" && bytes.byteLength > maxFileBytes)
      throw fallbackError("oversized", messages.oversized);
    if (typeof Worker === "undefined")
      throw fallbackError("cad-worker-unavailable", messages.workerMissing);
    const id = ++taskId;
    const prepared = await new Promise<PreparedCadDocument>(
      (resolve, reject) => {
        let worker: Worker;
        try {
          worker = new Worker(new URL("./cad.worker.js", import.meta.url), {
            type: "module",
            name: "file-viewer-cad",
          });
        } catch {
          reject(
            fallbackError("cad-worker-unavailable", messages.workerBlocked),
          );
          return;
        }
        let thumbnail: CadThumbnail | undefined;
        let settled = false;
        let progress = 0.12;
        let engineReady = false;
        let compiling = false;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        const finish = (result?: PreparedCadDocument, error?: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          clearInterval(heartbeat);
          context.signal.removeEventListener("abort", cancel);
          worker.onmessage = null;
          worker.onerror = null;
          worker.onmessageerror = null;
          worker.terminate();
          if (error) reject(error);
          else if (result) resolve(result);
        };
        const cancel = () => finish(undefined, aborted());
        const parseTimedOut = () => {
          const description = messages.parseTimeout;
          if (thumbnail)
            finish({
              kind: "thumbnail",
              thumbnail,
              fallbackDescription: description,
              diagnostics: thumbnailDiagnostics(description),
            });
          else
            finish(
              undefined,
              fallbackError("cad-timeout", messages.timeoutDownload),
            );
        };
        let timeout = setTimeout(
          () =>
            finish(
              undefined,
              fallbackError("cad-worker-unavailable", messages.bootTimeout),
            ),
          CAD_WORKER_BOOT_TIMEOUT_MS,
        );
        context.reportProgress?.({
          phase: "cad-boot",
          label: messages.boot,
          value: progress,
          estimated: true,
        });
        context.signal.addEventListener("abort", cancel, { once: true });
        worker.onerror = () =>
          finish(
            undefined,
            engineReady
              ? new Error("CAD parser Worker exited unexpectedly")
              : fallbackError("cad-worker-unavailable", messages.workerBlocked),
          );
        worker.onmessageerror = () =>
          finish(undefined, new Error("Cannot deserialize CAD parser result"));
        worker.onmessage = async ({ data }: MessageEvent<CadWorkerMessage>) => {
          if (
            settled ||
            context.signal.aborted ||
            data?.version !== CAD_PROTOCOL_VERSION
          )
            return;
          if (data.type === "ready") {
            if (engineReady) return;
            engineReady = true;
            clearTimeout(timeout);
            timeout = setTimeout(parseTimedOut, limits.parseTimeoutMs);
            const reportParsing = () => {
              progress += (0.58 - progress) * 0.08;
              context.reportProgress?.({
                phase: "cad-parse",
                label: messages.parse,
                value: Math.min(progress, 0.58),
                estimated: true,
              });
            };
            reportParsing();
            heartbeat = setInterval(reportParsing, 400);
            try {
              worker.postMessage(
                {
                  version: CAD_PROTOCOL_VERSION,
                  taskId: id,
                  bytes,
                  limits,
                  maxFileBytes,
                },
                [bytes],
              );
            } catch (error) {
              finish(undefined, error);
            }
            return;
          }
          if (!engineReady || data.taskId !== id) return;
          if (data.type === "thumbnail") {
            if (validThumbnail(data.thumbnail)) thumbnail = data.thumbnail;
            return;
          }
          if (data.type === "progress") {
            if (data.phase === "compile") {
              clearInterval(heartbeat);
              if (!compiling) {
                compiling = true;
                clearTimeout(timeout);
                timeout = setTimeout(() => {
                  const description = messages.compileTimeout;
                  if (thumbnail)
                    finish({
                      kind: "thumbnail",
                      thumbnail,
                      fallbackDescription: description,
                      diagnostics: thumbnailDiagnostics(description),
                    });
                  else
                    finish(
                      undefined,
                      fallbackError("cad-timeout", description),
                    );
                }, 20_000);
              }
              progress = Math.max(
                progress,
                0.6 + Math.max(0, Math.min(1, data.value ?? 0)) * 0.25,
              );
              context.reportProgress?.({
                phase: "cad-compile",
                label: messages.compile,
                value: progress,
                estimated: true,
              });
            }
            return;
          }
          if (data.type === "failure") {
            finish(
              undefined,
              data.reason === "unexpected"
                ? new Error(data.description)
                : fallbackError(
                    data.reason,
                    messages.failure(data.reason, data.description),
                  ),
            );
            return;
          }
          if (data.type === "result") {
            worker.terminate();
            try {
              await validatePrepared(data.prepared, limits, context.signal);
              if (!settled) finish(data.prepared);
            } catch (error) {
              finish(undefined, error);
            }
          }
        };
        if (context.signal.aborted) {
          cancel();
          return;
        }
      },
    );
    if (context.signal.aborted) throw aborted();
    context.reportProgress?.({
      phase: "cad-mount",
      label: messages.mount,
      value: 0.85,
      estimated: true,
    });
    if (!retainPrepared(prepared)) {
      const description = messages.memoryThumbnail;
      if (prepared.thumbnail)
        return {
          kind: "thumbnail",
          thumbnail: prepared.thumbnail,
          fallbackDescription: description,
          diagnostics: thumbnailDiagnostics(description),
        };
      throw fallbackError("cad-security-limit", messages.memoryDownload);
    }
    try {
      options.onDiagnostics?.(prepared.diagnostics);
    } catch (error) {
      releaseCadPrepared(prepared);
      throw error;
    }
    return prepared;
  } finally {
    release();
  }
}
function thumbnailDiagnostics(description: string): CadDiagnostics {
  return {
    notices: [{ code: "saved-preview", message: description, count: 1 }],
    entityCount: 0,
    renderedEntityCount: 0,
    skippedEntityCount: 0,
    has3d: false,
    partial: true,
  };
}
