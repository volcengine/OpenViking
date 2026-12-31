import { createElement } from "react";
import type {
  Adapter,
  ContentRendererProps,
  Prepared3DModel,
} from "../../core/types";
import { isStepHeader } from "../model-3d/sniff";
import {
  isStep,
  STEP_BYTES,
  STEP_EXTENSIONS,
  STEP_MIME_TYPES,
  stepSource,
} from "./detect";

export { isStep, STEP_BYTES, stepSource };

/** Built-in lazy STEP 3D preview adapter backed by the internal prebuilt worker. */
export const stepAdapter: Adapter<Prepared3DModel> = () => ({
  name: "step",
  mode: "content-based",
  match: {
    extensions: STEP_EXTENSIONS,
    fileTypes: ["step", "stp"],
    mimeTypes: STEP_MIME_TYPES,
  },
  readLimits: { maxMainBytes: STEP_BYTES },
  assess: async (content, ctx) => {
    if (ctx.size !== undefined && ctx.size > STEP_BYTES) {
      return { mode: "download", reason: "3d-security-limit" };
    }
    content.setReadLimit(STEP_BYTES);
    return { mode: "full" };
  },
  load: async () => {
    const { ModelThreeDViewer } = await import("../model-3d/ModelThreeDViewer");
    return {
      Component: (props: ContentRendererProps<Prepared3DModel>) =>
        createElement(ModelThreeDViewer, { ...props, showToolbar: true }),
    };
  },
  prepare: async (source, ctx): Promise<Prepared3DModel> => {
    if (ctx.signal.aborted) throw new DOMException("Aborted", "AbortError");
    const content = source as import("../../core/resource").ResolvedContent;
    const [head, blob, meta] = await Promise.all([
      content.getHeadBytes(4096),
      content.getBlob(),
      content.getMeta(),
    ]);
    if (ctx.signal.aborted) throw new DOMException("Aborted", "AbortError");
    if (blob.size > STEP_BYTES || !isStepHeader(head)) {
      throw Object.assign(new Error("Invalid STEP source"), {
        downloadReason: "corrupt-or-unsupported-3d" as const,
      });
    }
    const fileName = meta.fileName ?? "model.step";
    const mainFile = new File([blob], fileName, {
      type: blob.type || "model/step",
    });
    const { StepFileViewer } = await import(
      "../../../three-d-file-viewer/StepFileViewer"
    );
    if (ctx.signal.aborted) throw new DOMException("Aborted", "AbortError");
    return {
      Component: StepFileViewer,
      format: "step",
      maxFileBytes: STEP_BYTES,
      mainFile,
      resourceFiles: [],
    };
  },
  resolveToolbarCapabilities: () => ({
    page: false,
    search: false,
    zoom: false,
  }),
});
