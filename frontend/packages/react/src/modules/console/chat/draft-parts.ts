import type {
  VikingBotDraft,
  VikingBotMessagePart,
} from '../../../components/viking-bot/model.js';
import { buildVikingBotMessage } from './viking-bot-message.js';

export function draftParts(draft: VikingBotDraft): VikingBotMessagePart[] {
  // What is sent is what is shown: a draft with references is the prompt the model
  // receives. That prompt is Markdown, so its headings render as in the Console;
  // text the user typed alone stays literal.
  const withReferences = Boolean(draft.references?.length);
  const text = buildVikingBotMessage(draft.text, draft.references);
  const prompt: VikingBotMessagePart = {
    type: 'text',
    text,
    format: withReferences ? 'markdown' : 'plain',
  };
  return [
    ...(text ? [prompt] : []),
    ...draft.attachments.map((attachment): VikingBotMessagePart =>
      attachment.mimeType?.startsWith('image/') && attachment.previewUrl
        ? {
            type: 'image',
            src: attachment.previewUrl,
            alt: attachment.name,
          }
        : {
            type: 'attachment',
            name: attachment.name,
            mimeType: attachment.mimeType,
            previewUrl: attachment.previewUrl,
          },
    ),
  ];
}
