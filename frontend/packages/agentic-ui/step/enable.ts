// Source hosts import this once before mounting FileViewer or FilePreview.
import '../src/components/file-viewer/style/adapters/model-3d/model-3d-viewer.less';
import '../src/components/three-d-file-viewer/style/index.less';
import { model3d } from '../src/components/file-viewer/adapters/model-3d';
import { registerStep } from '../src/components/file-viewer/adapters/step';

export function enableStepPreview() {
  registerStep(
    model3d(),
    new URL('./target/web/ov-cad.js', import.meta.url).href,
  );
}
