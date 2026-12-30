import type { Adapter, Prepared3DModel } from '../../core/types';
import type { FileSource } from '../../types';

export const STEP_BYTES = 24 * 1024 * 1024;
const extensions = ['step', 'stp'];
const mimeTypes = ['model/step', 'application/step', 'application/x-step'];
export const isStep = (name?: string, mime?: string) =>
  /\.ste?p$/i.test(name ?? '') ||
  mimeTypes.includes(mime?.split(';')[0]?.trim().toLowerCase() ?? '');

// Only the opt-in source host imports the renderer and generated worker.
// The default FilePreview bundle has no engine or dynamic engine import.
let installed: { renderer: Adapter<Prepared3DModel>; url: string } | undefined;
export function registerStep(renderer: Adapter<Prepared3DModel>, url: string) {
  installed = { renderer, url };
}
export const getStepWorker = () => installed?.url;

export function stepSource(source: FileSource): FileSource {
  const file = source.kind === 'file' ? source.file : undefined;
  if (!isStep(source.name ?? file?.name, file?.type)) return source;
  return source.fileType === 'step' ? source : { ...source, fileType: 'step' };
}

export const stepAdapter: Adapter<Prepared3DModel> = (context) => {
  const match = { extensions, fileTypes: ['step', 'stp'], mimeTypes };
  const model = installed?.renderer(context);
  if (model)
    return {
      ...model,
      match,
      name: 'step',
      readLimits: { maxMainBytes: STEP_BYTES },
    };
  return {
    name: 'step',
    mode: 'content-based',
    match,
    assess: () => ({ mode: 'download', reason: 'unsupported' }),
    load: async () => ({ Component: () => null }),
  };
};
