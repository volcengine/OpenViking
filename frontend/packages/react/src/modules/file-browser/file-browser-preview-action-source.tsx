import { markPreviewAction } from '../../shared/analytics/preview-actions.js';
import { writeTextToClipboard } from '../../shared/clipboard.js';
import { copyOverviewText } from '../../shared/markdown/overview-links.js';
import { CopyIcon } from '../../icons/index.js';
import type {
  FilePreviewAction,
  FilePreviewActions,
} from '../../components/file-preview/index.js';
import type { FileBrowserPreviewActionContext } from './preview-types.js';
import type { ResolvedLabels } from './file-browser-labels.js';

export function previewActionContext(
  context: FilePreviewActions,
  controls: Pick<FileBrowserPreviewActionContext, 'canDelete' | 'deleteFile'>,
  items: readonly (readonly FilePreviewAction[])[],
  allowCopyContent: boolean,
  text: ResolvedLabels,
): FileBrowserPreviewActionContext {
  const content = context.editing ? context.draft : context.source?.content;
  const commands: FilePreviewAction[] = [];
  if (
    typeof content === 'string' &&
    (context.editing || content.length > 0) &&
    allowCopyContent
  ) {
    commands.push(
      markPreviewAction(
        {
          key: 'copyContent',
          label: text.copyContent,
          icon: <CopyIcon />,
          copyFeedback: {
            successLabel: text.copyContentCopied,
            identity: JSON.stringify([
              context.source?.path,
              context.source?.fileName,
              context.levelKey,
            ]),
          },
          className: 'ov-file-browser__preview-action--copy-content',
          onClick: () =>
            writeTextToClipboard(
              !context.editing && context.levelKey === 'l1' && context.path
                ? copyOverviewText(content, context.path)
                : content,
            ),
        },
        'copyContent',
      ),
    );
  }
  return {
    ...context,
    ...controls,
    defaultActions: [[...commands, ...(items[0] ?? [])], ...items.slice(1)],
  };
}
