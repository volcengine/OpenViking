import type { FileSource } from "../../types";

export const STEP_BYTES = 24 * 1024 * 1024;
export const STEP_EXTENSIONS = ["step", "stp"];
export const STEP_MIME_TYPES = [
  "model/step",
  "application/step",
  "application/x-step",
];

export const isStep = (name?: string, mime?: string) =>
  /\.ste?p$/i.test(name ?? "") ||
  STEP_MIME_TYPES.includes(mime?.split(";")[0]?.trim().toLowerCase() ?? "");

export function stepSource(source: FileSource): FileSource {
  // Explicit fileType hint always takes precedence over extension and MIME.
  if (source.fileType?.trim()) return source;
  const file = source.kind === "file" ? source.file : undefined;
  if (!isStep(source.name ?? file?.name, file?.type)) return source;
  return { ...source, fileType: "step" };
}
