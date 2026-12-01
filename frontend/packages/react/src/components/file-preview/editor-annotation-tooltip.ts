import type { Tooltip } from '@codemirror/view';
import type { FilePreviewEditorAnnotation } from './types.js';

export const tooltipClass = 'ov-file-preview__annotation-tooltip';

export function annotationTooltip(
  pos: number,
  annotations: readonly FilePreviewEditorAnnotation[],
): Tooltip {
  return {
    pos,
    above: true,
    arrow: true,
    create(view) {
      const doc = view.dom.ownerDocument;
      const dom = doc.createElement('div');
      dom.className = tooltipClass;
      dom.setAttribute('role', 'tooltip');
      const content = doc.createElement('div');
      content.className = 'ov-file-preview__annotation-tooltip-content';
      for (const annotation of annotations) {
        // The reason is what a reader needs here; the description only repeats the
        // line they are already hovering. It stays as the fallback for annotations
        // built without one. One block per conflict, so a line shared by several
        // conflicts lists each reason.
        const section = doc.createElement('section');
        const reason = doc.createElement('p');
        reason.textContent = annotation.reason ?? annotation.description;
        section.append(reason);
        content.append(section);
      }
      dom.append(content);
      return { dom };
    },
  };
}
